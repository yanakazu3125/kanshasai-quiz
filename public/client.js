// ルームIDを取得（URLパラメータから）
const urlParams = new URLSearchParams(window.location.search);
let currentRoomId = urlParams.get('roomId') || 'default';

const statusElement = document.getElementById('status');    
const questionTextElement = document.getElementById('question-text'); 
const optionsElement = document.getElementById('options'); 
const feedbackElement = document.getElementById('feedback'); 
const myScoreElement = document.getElementById('my-score'); 

const roomSection = document.getElementById('room-section');
const roomIdInput = document.getElementById('roomIdInput');
const setRoomIdBtn = document.getElementById('setRoomIdBtn');
const nicknameSection = document.getElementById('nickname-section');
const nicknameInput = document.getElementById('nicknameInput');
const setNicknameBtn = document.getElementById('setNicknameBtn');
const quizSection = document.getElementById('quiz-section');

let currentQuestionId = null;
let myScore = 0;
let myNickname = '匿名参加者';
let socket = null;

let currentQuestion = null; // 受信済みの問題（表示画面に合わせて少しずつ見せる）

// 問題文を表示する（animate: 登場アニメを付けるか）
function showQuestionText(animate) {
    if (!currentQuestion) return;
    const alreadyShown = !questionTextElement.classList.contains('is-waiting') &&
        questionTextElement.textContent === currentQuestion.text;
    questionTextElement.classList.remove('is-waiting');
    questionTextElement.textContent = currentQuestion.text;
    if (animate && !alreadyShown) {
        questionTextElement.classList.remove('pop-in');
        void questionTextElement.offsetWidth; // アニメを再生し直す
        questionTextElement.classList.add('pop-in');
    }
}

// 選択肢ボタンを表示して回答できるようにする（animate: A→Dの順に登場）
function showOptions(animate) {
    if (!currentQuestion || optionsElement.children.length) return;
    currentQuestion.options.forEach((option, index) => {
        const button = document.createElement('button');
        button.classList.add('option-button');
        if (animate) {
            button.classList.add('pop-in');
            button.style.animationDelay = `${index * 0.08}s`;
        }
        button.dataset.option = option.id;
        button.textContent = option.text;
        button.onclick = () => sendAnswer(option.id);
        optionsElement.appendChild(button);
    });
    const countdownContainer = document.getElementById('countdown-container');
    if (countdownContainer) countdownContainer.style.display = 'block';
    setFeedback('回答してください');
}

// メッセージ表示（色は participant.css のクラスで指定）
// kind: "" | "sent" | "warn" | "timeup" | "final"
function setFeedback(text, kind = "") {
    feedbackElement.textContent = text;
    feedbackElement.className = kind ? `is-${kind}` : "";
}

// カウントダウンの見た目（kind: "" | "hurry" | "timeup"）
function setCountdownState(countdownElement, kind = "") {
    countdownElement.classList.toggle("is-hurry", kind === "hurry");
    countdownElement.classList.toggle("is-timeup", kind === "timeup");
}

// ルームIDが指定されていない場合は入力欄を表示
if (!urlParams.get('roomId')) {
    roomSection.style.display = 'block';
    nicknameSection.style.display = 'none';
    
    setRoomIdBtn.onclick = () => {
        const roomId = roomIdInput.value.trim();
        if (roomId) {
            currentRoomId = roomId;
            connectToRoom();
            roomSection.style.display = 'none';
            nicknameSection.style.display = 'block';
        } else {
            alert('ルームIDを入力してください');
        }
    };
} else {
    // ルームIDが指定されている場合は直接接続
    connectToRoom();
}

// ロゴの「新郎新婦の」を、このルームで設定された名前に置き換える
async function loadLogoNames() {
    try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoomId)}/title-names`);
        if (!res.ok) return;
        const data = await res.json();
        applyLogoNames(document.getElementById('participant-logo'), data.titleNames);
    } catch (error) {
        console.warn('ロゴの名前の取得に失敗:', error);
    }
}

// 参加者ID（ルームごと）。スマホに保存しておき、別の画面に行って戻ってきた時や
// ページを開き直した時に、同じ参加者（ニックネーム・正解数）として続けられるようにする
function getParticipantKey(roomId) {
    const storageKey = `quiz-participant-${roomId}`;
    try {
        const saved = localStorage.getItem(storageKey);
        if (saved && /^[A-Za-z0-9-]{8,64}$/.test(saved)) return saved;
    } catch (e) {
        // 保存できない設定（プライベートブラウズ等）でも、このページを開いている間は同じIDを使う
    }
    const key = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    try {
        localStorage.setItem(storageKey, key);
    } catch (e) {}
    return key;
}

// Socket.IO接続（ルームIDを指定）
function connectToRoom() {
    loadLogoNames();
    socket = io({
        query: { roomId: currentRoomId },
        auth: { roomId: currentRoomId, participantKey: getParticipantKey(currentRoomId) },
    });

    setupSocketHandlers();
    watchReturnToPage();
}

// 別のアプリから戻ってきた時、つながっているつもりで止まっていることがあるので、
// すぐにサーバーへ確認し、返事がなければつなぎ直す
function watchReturnToPage() {
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !socket) return;
        if (!socket.connected) {
            socket.connect();
            return;
        }
        socket.timeout(3000).emit('clientPing', (err) => {
            if (err) {
                socket.disconnect();
                socket.connect();
            }
        });
    });
}

// --- 回答をサーバーに送信する関数 ---
function sendAnswer(optionId) {
    console.log('sendAnswer関数が呼び出されました:', optionId);
    if (!currentQuestionId) {
        setFeedback('まだ問題がありません。', 'warn');
        console.warn('sendAnswer: currentQuestionIdが設定されていません。');
        return;
    }
    // 回答ボタンを無効にする（二重回答防止）
    Array.from(optionsElement.children).forEach(button => {
        button.disabled = true;
        // 自分が選んだ選択肢を目立たせる
        button.classList.toggle('selected', button.dataset.option === optionId);
    });

    socket.emit('answer', { questionId: currentQuestionId, selectedOptionId: optionId });
    console.log(`回答を送信: 問題ID ${currentQuestionId}, 選択肢ID ${optionId}`);
    setFeedback('回答を送信しました。', 'sent');
}

function setupSocketHandlers() {
    // サーバーに接続した時のイベント
    socket.on('connect', () => {
        statusElement.textContent = `サーバーに接続済み (ルーム: ${currentRoomId})`;
        console.log('Connected to server, roomId:', currentRoomId);
    });

    // サーバーから、この参加者の状態（ニックネーム登録済みか・正解数）が届く
    socket.on('participantState', (state) => {
        if (state && state.nickname) {
            // つなぎ直し：ニックネーム入力を飛ばしてクイズ画面に戻る
            myNickname = state.nickname;
            nicknameSection.style.display = 'none';
            if (quizSection) quizSection.style.display = 'block';
            statusElement.textContent = `サーバーに接続済み (${myNickname})`;
            myScore = state.score || 0;
            myScoreElement.textContent = `あなたの正解数: ${myScore}`;
        } else {
            nicknameSection.style.display = 'block';
            if (quizSection) quizSection.style.display = 'none';
        }
    });

    //ニックネーム設定ボタンのイベントリスナー
    setNicknameBtn.onclick = () => {
        const inputNickname = nicknameInput.value.trim();
        if (inputNickname) {
            myNickname = inputNickname;
            socket.emit('setNickname', { nickname: myNickname });
            console.log(`ニックネームを送信: ${myNickname}`);
        } else {
            alert('ニックネームを入力してください。');
        }
    };

    //サーバーからニックネーム設定成功の通知を受信
    socket.on('setNicknameSuccess', (data) => {
        myNickname = data.nickname;
        nicknameSection.style.display = 'none'; // ニックネームセクションを非表示
        if (quizSection) quizSection.style.display = 'block'; // クイズセクションを表示
        statusElement.textContent = `サーバーに接続済み (${myNickname})`;
        console.log(`ニックネーム設定成功: ${myNickname}`);
    });

    // サーバーから切断された時のイベント
    socket.on('disconnect', () => {
        console.log('Disconnected from server');
        statusElement.textContent = '通信が切れました。つなぎ直しています…';
        // 回答ボタンは、つなぎ直して今の問題が届くまで押せないようにする
        Array.from(optionsElement.children).forEach(button => button.disabled = true);
    });

    // サーバーからの一般的なメッセージを受信 (クイズ開始前など)
    socket.on('message', (msg) => {
        console.log('サーバーからのメッセージ:', msg);
        setFeedback(msg);
        questionTextElement.textContent = '準備中...'; // クイズ開始前の状態を示す
        optionsElement.innerHTML = '';
    });

    // サーバーから問題データが送られてきた時
    // 問題文・選択肢は、会場の表示画面で出したタイミングに合わせて表示する
    // （questionTextRevealed / optionsRevealed イベント）
    socket.on('question', (questionData) => {
        console.log('参加者画面: 問題データを受信しました:', questionData);

        currentQuestionId = String(questionData.id);
        currentQuestion = questionData;
        const reveal = questionData.reveal || { text: false, options: false };

        // カウントダウンと選択肢は、選択肢が出るまで隠しておく
        const countdownContainer = document.getElementById('countdown-container');
        if (countdownContainer) countdownContainer.style.display = 'none';
        optionsElement.innerHTML = '';

        if (reveal.options) {
            showQuestionText(false);
            showOptions(false);
            if (questionData.answeredOptionId) {
                Array.from(optionsElement.children).forEach(button => {
                    button.disabled = true;
                    button.classList.toggle('selected', button.dataset.option === questionData.answeredOptionId);
                });
                setFeedback('回答済みです。', 'sent');
            }
        } else if (reveal.text) {
            showQuestionText(false);
            setFeedback('選択肢が出るまでお待ちください');
        } else {
            questionTextElement.textContent = '問題が出るまでお待ちください';
            questionTextElement.classList.add('is-waiting');
            setFeedback('スクリーンに注目！');
        }

        if (questionData.newScore !== undefined) {
            myScore = questionData.newScore;
            myScoreElement.textContent = `あなたの正解数: ${myScore}`;
            console.log(`参加者画面: スコアが更新されました: ${myScore}`);
        }
    });

    // 表示画面で問題文が出た
    socket.on('questionTextRevealed', (data) => {
        if (!currentQuestion || String(data.questionId) !== currentQuestionId) return;
        showQuestionText(true);
        setFeedback('選択肢が出るまでお待ちください');
    });

    // 表示画面で選択肢が出た（同時にカウントダウン開始）
    socket.on('optionsRevealed', (data) => {
        if (!currentQuestion || String(data.questionId) !== currentQuestionId) return;
        showQuestionText(false);
        showOptions(true);
    });

    // クイズが開始されたことを通知
    socket.on('quizStarted', () => {
        statusElement.textContent = 'クイズが開始されました！';
        setFeedback('最初の問題をお待ちください...');
        myScore = 0; // スコアをリセット
        myScoreElement.textContent = `あなたの正解数: ${myScore}`;
    });

    // クイズが終了したことを通知
    socket.on('quizEnded', (data) => {
        questionTextElement.textContent = data.message || 'クイズは終了しました！';
        optionsElement.innerHTML = '';
        // 変更: フィードバック要素のみを使って最終スコアを表示
        setFeedback(`あなたの最終正解数: ${data.finalScore !== undefined ? data.finalScore : myScore}`, 'final');
        statusElement.textContent = 'クイズ終了';
        
        // カウントダウンを非表示
        const countdownContainer = document.getElementById('countdown-container');
        if (countdownContainer) {
            countdownContainer.style.display = 'none';
        }

        myScoreElement.textContent = ''; // スコア表示は最終スコアにまとめる

        if (data.finalScore !== undefined) {
            myScore = data.finalScore;
        }

        Array.from(optionsElement.children).forEach(button => button.disabled = true);
    });

    // サーバーからカウントダウン情報を受信
    socket.on('countdown', (remainingTime) => {
        const countdownElement = document.getElementById('countdown');
        const countdownContainer = document.getElementById('countdown-container');
        
        if (remainingTime > 0 && currentQuestionId) {
            // カウントダウンを表示
            if (countdownElement) {
                countdownElement.textContent = remainingTime;
                countdownContainer.style.display = 'block';
            }
            
            // 残り時間が3秒以下になったら赤色にする
            if (countdownElement) {
                setCountdownState(countdownElement, remainingTime <= 3 ? 'hurry' : '');
            }
            
            // 回答時間中はボタンを有効にする (問題が表示されていれば)
            if (currentQuestionId && Array.from(optionsElement.children).some(btn => !btn.disabled)) {
                Array.from(optionsElement.children).forEach(button => button.disabled = false);
            }
        } else {
            // 時間切れになったら回答ボタンを無効にする
            if (countdownElement) {
                countdownElement.textContent = '0';
                setCountdownState(countdownElement, 'timeup');
            }
            Array.from(optionsElement.children).forEach(button => button.disabled = true);
            setFeedback('回答時間が終了しました。', 'timeup');
        }
    });
}
