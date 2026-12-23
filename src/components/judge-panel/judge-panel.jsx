import React, {useState, useEffect, useRef} from 'react';
import PropTypes from 'prop-types';
import VM from 'scratch-vm';
import {gradeSubmission, prepareVmForGrading} from '../../lib/tw-judge-engine.js';
import {scaffoldUrlForCourse} from '../../lib/scaffold-content.js';
import judgeManualRun from '../../lib/judge-manual-run.js';
import {fetchContestLock} from '../../lib/course-contest-lock.js';
import {attachAnnotator} from '../../lib/annotator.js';
import {toggleInkPad} from '../../lib/inkpad.js';
import {
    annotationKeyForTask,
    installWorkDraft,
    saveWorkDraftNow,
    setDraftContext,
    subscribeNotice,
    subscribeRestore
} from '../../lib/ydws-work-draft.js';
import TaskList, {CourseTaskList, saveActiveCode, loadSavedCode} from './task-list.jsx';
import {isRemoteCourseCode} from '../../lib/remote-course.js';
import styles from './judge-panel.css';

/**
 * MVP-33後續：題目面板，仿官方平台(demo.csie.ntnu.edu.tw/ps)的
 * 說明/自行測試/評分/評分紀錄四分頁版面，加上方案C的課程/題目瀏覽清單
 * （取代BlocklyYdws的courseCode輸入代碼方式）。
 */

const TABS = [
    {id: 'description', label: '說明'},
    {id: 'selftest', label: '自行測試'},
    {id: 'grading', label: '評分'},
    {id: 'history', label: '評分紀錄'}
];

const HISTORY_STORAGE_KEY_PREFIX = 'osepJudgeHistory:';

// 累計造訪次數計數器（純統計用途，不記錄任何個人資訊）。
const VISIT_COUNTER_URL = 'https://osep-judge-visit-counter.tnjboxing.workers.dev/hit';

const loadHistory = taskCode => {
    try {
        const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY_PREFIX + taskCode);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
};

const saveHistoryEntry = (taskCode, entry) => {
    const history = [entry, ...loadHistory(taskCode)].slice(0, 50);
    try {
        window.localStorage.setItem(HISTORY_STORAGE_KEY_PREFIX + taskCode, JSON.stringify(history));
    } catch (e) {
        // localStorage不可用或已滿，忽略，不影響評分本身
    }
    return history;
};

/**
 * 評分/自行測試前後保存並還原每個角色的visible狀態（見tw-judge-engine.js的visible陷阱說明），
 * 避免影響學生原本編輯畫面。
 */
const withVisibilityRestore = async (vm, fn) => {
    const previousVisibility = vm.runtime.targets.map(target => ({target, visible: target.visible}));
    try {
        prepareVmForGrading(vm);
        return await fn();
    } finally {
        previousVisibility.forEach(({target, visible}) => {
            target.visible = visible;
        });
    }
};

/**
 * 2026-11-05：學習／競賽模式切換。課程只要有任何一題附範例答案，學生可自行切換（預設競賽模式）；
 * 沒有範例的課程或教師在BlocklyYdws教師後台鎖定測驗的課程，固定競賽模式。
 * 競賽模式不能載入範例、評分只顯示每筆是否通過；學習模式可載入範例、評分顯示詳細比對。
 */
const MODES = [
    {id: 'learning', label: '學習模式', hint: '學習模式：可以載入範例，評分會顯示輸入、預期輸出與實際輸出。'},
    {id: 'contest', label: '競賽模式', hint: '競賽模式：不能載入範例，評分只顯示每筆測資是否通過。'}
];

const ModeSwitch = ({mode, lockReason, onChange}) => (
    <div className={styles.modeBar}>
        <div
            aria-label="切換學習模式或競賽模式"
            className={styles.modeSwitch}
            role="group"
        >
            {MODES.map(item => (
                <button
                    className={mode === item.id ? styles.modeButtonActive : styles.modeButton}
                    data-mode={item.id}
                    disabled={Boolean(lockReason)}
                    key={item.id}
                    title={lockReason || item.hint}
                    onClick={() => onChange(item.id)}
                >
                    {mode === item.id && lockReason ? '🔒 ' : ''}{item.label}
                </button>
            ))}
        </div>
        {lockReason ? <span className={styles.modeLockNote}>{lockReason}</span> : null}
    </div>
);
ModeSwitch.propTypes = {
    lockReason: PropTypes.string,
    mode: PropTypes.oneOf(['learning', 'contest']).isRequired,
    onChange: PropTypes.func.isRequired
};

const escapeHtml = text => String(text === null || typeof text === 'undefined' ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// 2026-11-09：比照BlocklyYdws「查看完整任務」視窗，完整題目放在較寬的視窗裡，可以直接畫重點
// （畫記模組../../lib/annotator.js三個平台共用）。內容用HTML字串一次塞進去：畫記模組會改寫
// 這塊DOM，不能交給React管理；換題時用key重新掛載。
const renderFullTaskHtml = task => {
    const section = (heading, text) => (text ? `
        <h3 class="${styles.sectionHeading}">${heading}</h3>
        <p class="${styles.description}">${escapeHtml(text)}</p>` : '');
    const examples = task.examples.map((example, index) => `
        <div class="${styles.exampleBox}">
            <div class="${styles.exampleLabel}">範例 ${index + 1}</div>
            <table class="${styles.exampleTable}"><tbody>
                <tr><th>輸入</th><td><div class="${styles.exampleValue}">${escapeHtml(example.input)}</div></td></tr>
                <tr><th>輸出</th><td><div class="${styles.exampleValue}">${escapeHtml(example.output)}</div></td></tr>
                ${example.explanation ? `<tr><th>說明</th><td class="${styles.exampleExplanation}">${escapeHtml(example.explanation)}</td></tr>` : ''}
            </tbody></table>
        </div>`).join('');
    return `
        ${section('題目敘述', task.description)}
        ${section('輸入說明', task.inputDescription)}
        ${section('輸出說明', task.outputDescription)}
        <h3 class="${styles.sectionHeading}">範例測資</h3>
        ${examples}`;
};

const FullTaskModal = ({task, onClose}) => {
    const bodyRef = useRef(null);
    const html = renderFullTaskHtml(task);

    useEffect(() => attachAnnotator(bodyRef.current, annotationKeyForTask(task.code)), [task.code]);

    useEffect(() => {
        const handleKey = event => {
            if (event.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', handleKey);
        return () => window.removeEventListener('keydown', handleKey);
    }, [onClose]);

    return (
        <div
            className={styles.fullTaskBackdrop}
            onClick={event => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div
                aria-modal="true"
                className={styles.fullTaskCard}
                role="dialog"
            >
                <div className={styles.fullTaskHeader}>
                    <span>{task.title}</span>
                    <button
                        className={styles.backButton}
                        onClick={onClose}
                    >
                        關閉
                    </button>
                </div>
                <div
                    className={styles.fullTaskBody}
                    dangerouslySetInnerHTML={{__html: html}}
                    key={task.code}
                    ref={bodyRef}
                />
            </div>
        </div>
    );
};
FullTaskModal.propTypes = {
    onClose: PropTypes.func.isRequired,
    task: PropTypes.shape({
        code: PropTypes.string,
        title: PropTypes.string,
        description: PropTypes.string,
        inputDescription: PropTypes.string,
        outputDescription: PropTypes.string,
        examples: PropTypes.arrayOf(PropTypes.object)
    }).isRequired
};

const DescriptionTab = ({task, onLoadDemo, demoStatus, demoLoaded, scaffoldUrl, isContestMode, onOpenFullTask}) => (
    <div className={styles.tabContent}>
        <button
            className={styles.fullTaskButton}
            title="打開完整題目，可以在上面畫重點"
            onClick={onOpenFullTask}
        >
            🔍 查看完整題目（可畫重點）
        </button>
        <h3 className={styles.sectionHeading}>題目敘述</h3>
        <p className={styles.description}>{task.description}</p>
        {scaffoldUrl ? (
            <a
                className={styles.scaffoldLink}
                href={scaffoldUrl}
                rel="noopener noreferrer"
                target="_blank"
            >
                📘 延伸學習：這個主題的概念補充文件
            </a>
        ) : null}
        {/* 2026-11-01：比照BlocklyYdws題目頁的「輸入說明／輸出說明」區塊，空的就不顯示。 */}
        {task.inputDescription ? (
            <React.Fragment>
                <h3 className={styles.sectionHeading}>輸入說明</h3>
                <p className={styles.description}>{task.inputDescription}</p>
            </React.Fragment>
        ) : null}
        {task.outputDescription ? (
            <React.Fragment>
                <h3 className={styles.sectionHeading}>輸出說明</h3>
                <p className={styles.description}>{task.outputDescription}</p>
            </React.Fragment>
        ) : null}
        <h3 className={styles.sectionHeading}>範例測資</h3>
        {task.examples.map((example, index) => (
            <div className={styles.exampleBox} key={index}>
                <div className={styles.exampleLabel}>範例 {index + 1}</div>
                <table className={styles.exampleTable}>
                    <tbody>
                        <tr>
                            <th>輸入</th>
                            <td className={styles.exampleValue}>{example.input}</td>
                        </tr>
                        <tr>
                            <th>輸出</th>
                            <td className={styles.exampleValue}>{example.output}</td>
                        </tr>
                        {example.explanation ? (
                            <tr>
                                <th>說明</th>
                                <td className={styles.exampleExplanation}>{example.explanation}</td>
                            </tr>
                        ) : null}
                    </tbody>
                </table>
            </div>
        ))}
        {task.loadable && isContestMode ? (
            <div className={styles.demoStatus}>競賽模式不能載入範例；要看範例請切換到學習模式。</div>
        ) : null}
        {task.loadable && !isContestMode ? (
            <React.Fragment>
                <button
                    className={demoLoaded ? styles.demoButtonLoaded : styles.demoButton}
                    onClick={onLoadDemo}
                >
                    {demoLoaded ? '✓ 已載入範例答案' : '載入範例'}
                </button>
                {demoStatus ? (
                    <div className={styles.demoStatus}>{demoStatus}</div>
                ) : null}
            </React.Fragment>
        ) : null}
    </div>
);
DescriptionTab.propTypes = {
    demoLoaded: PropTypes.bool,
    demoStatus: PropTypes.string,
    isContestMode: PropTypes.bool,
    onLoadDemo: PropTypes.func.isRequired,
    onOpenFullTask: PropTypes.func.isRequired,
    scaffoldUrl: PropTypes.string,
    task: PropTypes.shape({
        description: PropTypes.string,
        examples: PropTypes.array,
        inputDescription: PropTypes.string,
        loadable: PropTypes.bool,
        outputDescription: PropTypes.string
    }).isRequired
};

/**
 * 2026-08-04：改成跟正式Scratch/官方競賽平台一樣的「手動測試」操作方式——按下開始後
 * 畫面右下角跳出真正的Scratch舞台，「詢問並等待」會跳出原生輸入框，一筆一筆手動輸入，
 * 不是像「評分」那樣一次把全部測資塞進一個字串自動跑完。這是刻意跟「評分」分開的兩種
 * 輸入模式（手動測試給學生用、評分給系統自動讀取），對齊國小學生已經熟悉的Scratch
 * 操作習慣（見judge-manual-run.js的說明——舞台平常用CSS隱藏，這裡暫時顯示出來）。
 */
// 2026-11-11：比照Blockly平台的無窮迴圈保護。Scratch本身不會讓瀏覽器當掉，但「重複無限次」或
// 停不下來的迴圈會讓手動測試一直跑、舞台不會收起來。不算等待輸入的時間，連續執行超過8秒就自動停止。
const LOOP_GUARD_LIMIT_MS = 8000;
const LOOP_GUARD_MESSAGE = '程式已經連續執行超過 8 秒，可能進入了無窮迴圈，已自動停止。' +
    '請檢查迴圈的結束條件（例如「重複直到」的條件會不會成立、計數變數有沒有改變）。';

const SelfTestTab = ({vm}) => {
    const [running, setRunning] = useState(false);
    const [output, setOutput] = useState(null);
    const [debugOutput, setDebugOutput] = useState(null);
    const [guardMessage, setGuardMessage] = useState(null);
    // 用ref存這次執行的攔截狀態（onSay handler／目前累積的說出／輸出訊息／輪詢計時器），
    // 讓poll的setInterval跟handleStop都能拿到同一份、不受React重新render影響。
    const runStateRef = useRef(null);

    const restoreVisibility = state => {
        if (!state || !state.previousVisibility) return;
        state.previousVisibility.forEach(({target, visible}) => {
            target.visible = visible;
        });
    };

    const finishRun = () => {
        const state = runStateRef.current;
        if (!state) return;
        clearInterval(state.poll);
        vm.runtime.off('SAY', state.onSay);
        vm.runtime.off('QUESTION', state.onQuestion);
        restoreVisibility(state);
        runStateRef.current = null;
        setOutput(state.capturedSay.join('\n'));
        setDebugOutput(state.capturedThink.join('\n'));
        setRunning(false);
        judgeManualRun.hide();
    };

    useEffect(() => () => {
        // 離開這個分頁/切換題目時，如果手動測試還在跑，把舞台藏回去、程式停掉、
        // 解除監聽、還原visible狀態，不要留著浮動視窗跟背景執行的程式。
        judgeManualRun.hide();
        vm.stopAll();
        if (runStateRef.current) {
            vm.runtime.off('SAY', runStateRef.current.onSay);
            vm.runtime.off('QUESTION', runStateRef.current.onQuestion);
            clearInterval(runStateRef.current.poll);
            restoreVisibility(runStateRef.current);
            runStateRef.current = null;
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleStart = () => {
        saveWorkDraftNow();
        setRunning(true);
        setOutput(null);
        setDebugOutput(null);
        setGuardMessage(null);

        const capturedSay = [];
        const capturedThink = [];
        const onSay = (target, type, text) => {
            if (type === 'say') capturedSay.push(text);
            else if (type === 'think') capturedThink.push(text);
        };
        vm.runtime.on('SAY', onSay);

        // 角色visible要維持false（跟評分用的prepareVmForGrading()一樣），不是true！
        // 這是scratch-vm本身故意設計的行為（node_modules/scratch-vm/src/blocks/
        // scratch3_sensing.js的_askNextQuestion()）：target.visible===true時，
        // 「詢問並等待」會emit空字串給QUESTION事件、改用SAY事件把問題文字echo成角色
        // 頭上的說話泡泡（畫在舞台canvas上）；但我們的舞台canvas本來就故意用minimal
        // 模式藏起來（只留輸入框），如果visible=true，問題文字會echo到「看不見的地方」，
        // 學生會看到一個沒有題目文字的空白輸入框。維持visible=false，問題文字才會直接
        // 放進輸入框上方的label（Question元件自己畫的，不依賴舞台canvas），這正是minimal
        // 模式下唯一看得到問題文字的地方。已實測驗證過這個因果關係。
        // 跑完/停止後會還原回原本的visible狀態（見restoreVisibility），不留副作用。
        const previousVisibility = vm.runtime.targets.map(target => ({target, visible: target.visible}));
        vm.runtime.targets.forEach(target => {
            if (!target.isStage) target.visible = false;
        });
        // 跟評分路徑（tw-judge-engine.js的prepareVmForGrading()）一樣開turbo模式，
        // 原因見那邊的註解——只影響迴圈/清單較重的程式跑多快，不影響「詢問並等待」
        // 真正等待學生輸入的行為（那是真的非同步等待，turbo模式不會跳過）。
        vm.setTurboMode(true);
        judgeManualRun.show();
        vm.greenFlag();

        // 等待「詢問並等待」輸入的時間不算；回答之後重新計時
        const guard = {waiting: false, busySince: Date.now()};
        const onQuestion = question => {
            guard.waiting = question !== null;
            guard.busySince = Date.now();
        };
        vm.runtime.on('QUESTION', onQuestion);

        const poll = setInterval(() => {
            if (vm.runtime.threads.length === 0) {
                finishRun();
                return;
            }
            if (!guard.waiting && Date.now() - guard.busySince > LOOP_GUARD_LIMIT_MS) {
                vm.stopAll();
                setGuardMessage(LOOP_GUARD_MESSAGE);
                finishRun();
            }
        }, 200);
        runStateRef.current = {onSay, onQuestion, capturedSay, capturedThink, poll, previousVisibility};
    };

    const handleStop = () => {
        vm.stopAll();
        finishRun();
    };

    return (
        <div className={styles.tabContent}>
            <p className={styles.placeholder}>
                按下「開始手動測試」，畫面右下角會跳出跟正式Scratch一樣的舞台——「詢問並等待」
                會跳出輸入框讓你一筆一筆手動輸入作答（不是自動帶入）。不計分、不比對答案，
                純粹讓你看看程式實際執行的樣子。
            </p>
            {running ? (
                <button
                    className={styles.runButton}
                    onClick={handleStop}
                >
                    停止（隱藏舞台）
                </button>
            ) : (
                <button
                    className={styles.runButton}
                    onClick={handleStart}
                >
                    開始手動測試
                </button>
            )}
            {guardMessage ? <p className={styles.guardMessage}>{guardMessage}</p> : null}
            {output !== null ? (
                <React.Fragment>
                    <h3 className={styles.sectionHeading}>輸出：（「說出」的內容，系統評分依據）</h3>
                    <div className={styles.selfTestOutput}>
                        {output || '（沒有任何「說出」內容）'}
                    </div>
                </React.Fragment>
            ) : null}
            {debugOutput ? (
                <React.Fragment>
                    <h3 className={styles.sectionHeading}>訊息：（「輸出至訊息視窗」積木，不計分）</h3>
                    <div className={styles.selfTestOutput}>{debugOutput}</div>
                </React.Fragment>
            ) : null}
        </div>
    );
};
SelfTestTab.propTypes = {
    vm: PropTypes.instanceOf(VM).isRequired
};

// 2026-11-01：比照blockly-lab的系統評分結果——學習模式每筆顯示使用者輸入/預期輸出/實際說出內容，
// 競賽模式只顯示每筆是否通過。評分面板較窄，改用每筆一張卡片而不是五欄表格。
const GradingResultCard = ({result, index, isContestMode}) => (
    <div className={result.pass ? styles.resultCardPass : styles.resultCardFail}>
        <div className={styles.resultCardHeader}>
            <span>第 {index + 1} 筆</span>
            <span className={result.pass ? styles.pass : styles.fail}>
                {result.pass ? '✓ 通過' : '✗ 未通過'}
            </span>
        </div>
        {isContestMode ? null : (
            <table className={styles.resultCardTable}>
                <tbody>
                    <tr>
                        <th>使用者輸入</th>
                        <td className={styles.exampleValue}>{result.input}</td>
                    </tr>
                    <tr>
                        <th>預期輸出</th>
                        <td className={styles.exampleValue}>{result.expectedOutput}</td>
                    </tr>
                    <tr>
                        <th>實際說出內容</th>
                        <td className={styles.exampleValue}>
                            {result.actualOutput}
                            {result.timedOut ? (
                                <div className={styles.resultTimedOut}>執行逾時（程式沒有在時間內結束）</div>
                            ) : null}
                        </td>
                    </tr>
                </tbody>
            </table>
        )}
    </div>
);
GradingResultCard.propTypes = {
    index: PropTypes.number.isRequired,
    isContestMode: PropTypes.bool,
    result: PropTypes.shape({
        actualOutput: PropTypes.string,
        expectedOutput: PropTypes.string,
        input: PropTypes.string,
        pass: PropTypes.bool,
        timedOut: PropTypes.bool
    }).isRequired
};

const GradingTab = ({grading, onRunGrading, demoLoaded, isContestMode}) => (
    <div className={styles.tabContent}>
        {demoLoaded ? (
            <div className={styles.demoWarningBanner}>
                ⚠ 目前畫布上的程式是「載入範例答案」載入的，不是學生自己寫的——這次評分
                （包含之後存進評分紀錄的結果）僅供功能測試參考，不能當作學生作答成績。
            </div>
        ) : null}
        <button
            className={styles.runButton}
            disabled={grading.isRunning}
            onClick={onRunGrading}
        >
            {grading.isRunning ? '評分中…' : '執行評分'}
        </button>
        {grading.results ? (
            <div className={styles.resultsBox}>
                <div className={styles.scoreLine}>
                    分數：{grading.totalScore} / {grading.maxScore}
                </div>
                <p className={styles.resultNote}>
                    {isContestMode ?
                        '競賽模式僅顯示每筆測資是否通過，不顯示輸入、預期輸出與實際輸出。' :
                        '系統評分只比對「說出」積木的內容，「輸出至訊息視窗」積木只是顯示訊息，不會列入評分。'}
                </p>
                {grading.results.map((result, index) => (
                    <GradingResultCard
                        index={index}
                        isContestMode={isContestMode}
                        key={index}
                        result={result}
                    />
                ))}
            </div>
        ) : null}
        {grading.error ? (
            <div className={styles.errorBox}>評分時發生錯誤：{grading.error}</div>
        ) : null}
    </div>
);
GradingTab.propTypes = {
    demoLoaded: PropTypes.bool,
    grading: PropTypes.shape({
        isRunning: PropTypes.bool,
        totalScore: PropTypes.number,
        maxScore: PropTypes.number,
        results: PropTypes.array,
        error: PropTypes.string
    }).isRequired,
    isContestMode: PropTypes.bool,
    onRunGrading: PropTypes.func.isRequired
};

const HistoryTab = ({history}) => (
    <div className={styles.tabContent}>
        {history.length === 0 ? (
            <p className={styles.placeholder}>還沒有評分紀錄，去「評分」分頁執行評分後會出現在這裡（存在這台電腦的瀏覽器裡）。</p>
        ) : (
            history.map((entry, index) => (
                <div
                    className={styles.historyItem}
                    key={index}
                >
                    <span>
                        {entry.totalScore} / {entry.maxScore}
                        {entry.demoLoaded ? (
                            <span className={styles.historyDemoTag}>載入範例</span>
                        ) : null}
                    </span>
                    <span className={styles.historyTime}>{new Date(entry.timestamp).toLocaleString()}</span>
                </div>
            ))
        )}
    </div>
);
HistoryTab.propTypes = {
    history: PropTypes.arrayOf(PropTypes.shape({
        totalScore: PropTypes.number,
        maxScore: PropTypes.number,
        timestamp: PropTypes.number,
        demoLoaded: PropTypes.bool
    })).isRequired
};

const InkPadButton = () => (
    <button
        className={styles.inkPadButton}
        title="在整個畫面上畫記（上課講解用，不會存檔；按 Esc 或「關閉」就清除）"
        onClick={toggleInkPad}
    >
        🖊 全頁畫筆
    </button>
);

const NoticeBar = ({text, onClose}) => (text ? (
    <div className={styles.noticeBar}>
        <span>{text}</span>
        <button
            className={styles.noticeClose}
            title="關閉提示"
            onClick={onClose}
        >
            ✕
        </button>
    </div>
) : null);
NoticeBar.propTypes = {
    text: PropTypes.string,
    onClose: PropTypes.func.isRequired
};

const JudgePanel = ({vm}) => {
    const [selectedTaskCode, setSelectedTaskCode] = useState(null);
    // 2026-09-05：解完題按「返回」時，記住剛剛那一題屬於哪個課程，回去該課程自己的題目清單，
    // 而不是每次都砍回最上層的全部課程列表（見下面handleBackFromTask）。
    const [viewingCourseCode, setViewingCourseCode] = useState(null);
    const [activeTab, setActiveTab] = useState('description');
    const [fullTaskOpen, setFullTaskOpen] = useState(false);
    const [grading, setGrading] = useState({
        isRunning: false,
        totalScore: null,
        maxScore: null,
        results: null,
        error: null
    });
    const [demoStatus, setDemoStatus] = useState(null);
    const [demoLoaded, setDemoLoaded] = useState(false);
    const [history, setHistory] = useState([]);
    const [visitCount, setVisitCount] = useState(null);
    const [judgeContent, setJudgeContent] = useState(null);
    const [taskDetail, setTaskDetail] = useState(null);
    const [taskLoading, setTaskLoading] = useState(false);
    // 目前課程的模式狀態；換課程時才重新決定（同一課程切換題目維持學生選的模式）
    const [courseMode, setCourseMode] = useState({courseCode: null, mode: 'contest', lockReason: ''});
    // 2026-11-11：自動還原／載入檔案時的提示訊息（見ydws-work-draft.js）
    const [notice, setNotice] = useState(null);
    const [restoreInfo, setRestoreInfo] = useState(null);

    useEffect(() => {
        installWorkDraft(vm);
        const offNotice = subscribeNotice(setNotice);
        const offRestore = subscribeRestore(setRestoreInfo);
        return () => {
            offNotice();
            offRestore();
        };
    }, [vm]);

    // judge-content/是課程資料模組（跟平台程式碼本身無關），改成動態載入讓webpack把它切成
    // 獨立chunk：上架新題目只讓對應課程檔案的雜湊變、平台UI改動只讓主程式碼的雜湊變，兩者
    // 互不拖累對方的瀏覽器快取。這裡載入的index.js本身只帶manifest（輕量課程/題目清單），
    // 個別課程的完整資料（description/testCases等）要點進某個題目才會另外動態載入，見下面
    // 針對selectedTaskCode的useEffect。
    useEffect(() => {
        let cancelled = false;
        import(/* webpackChunkName: "judge-content" */ '../../lib/judge-content/index.js').then(async mod => {
            // 外部題目（2026-12-23）：網址 ?course= 或上次輸入的課程代碼是外部題目代碼時，先向 Worker
            // 要題目、併進課程清單，再交給下面的一鍵直達／還原上次程式流程（它們只認 courses 裡有的課程）
            const params = new URLSearchParams(window.location.search);
            const pending = [params.get('course'), loadSavedCode()].filter(code => isRemoteCourseCode(code));
            const remote = (await Promise.all(pending.map(code => mod.loadRemoteCourse(code)))).filter(Boolean);
            if (!cancelled) {
                const remoteCodes = remote.map(course => course.code);
                setJudgeContent({
                    courses: [...mod.courses, ...remote.filter((course, i) => remoteCodes.indexOf(course.code) === i)],
                    findTaskByCode: mod.findTaskByCode,
                    loadRemoteCourse: mod.loadRemoteCourse
                });
            }
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // 一鍵直達（2026-09-26）：網址帶 ?course=課程代碼&task=題號 時（例如
    // ?course=B3-02-ListStats&task=CNT01-020），課程清單載入後自動用該代碼解鎖課程；有指定
    // task就直接開那一題，否則停在該課程的題目清單。供teaching-scaffolds/basic/自主學習教材
    // 的「前往練習」按鈕使用。代碼或題號對不到時不做任何事，維持原本的課程清單畫面。
    const deepLinkedRef = useRef(false);
    useEffect(() => {
        if (!judgeContent || deepLinkedRef.current) return;
        deepLinkedRef.current = true;
        const params = new URLSearchParams(window.location.search);
        const code = (params.get('course') || '').trim().toLowerCase();
        if (!code) return;
        const course = judgeContent.courses.find(item =>
            (item.unlockCode && item.unlockCode.toLowerCase() === code) || item.code.toLowerCase() === code
        );
        if (!course) return;
        if (course.unlockCode) saveActiveCode(course.unlockCode);
        const taskId = (params.get('task') || '').trim();
        const matchedTask = taskId ? course.tasks.find(item => item.id === taskId) : null;
        if (matchedTask) {
            setSelectedTaskCode(matchedTask.code);
        } else {
            setViewingCourseCode(course.code);
        }
    }, [judgeContent]);

    // 2026-11-11：重新整理後還原上次的程式。網址沒有指定課程時，也回到上次做的那一題；
    // 「載入過範例」的標記跟著暫存一起還原，不能靠重新整理洗掉。
    // 只還原一次：外部題目載入後 judgeContent 會更新，不能因此又跳回上次那一題
    const restoredRef = useRef(false);
    useEffect(() => {
        if (!judgeContent || !restoreInfo || restoredRef.current) return;
        restoredRef.current = true;
        if (restoreInfo.demoLoaded) setDemoLoaded(true);
        const hasDeepLink = Boolean(new URLSearchParams(window.location.search).get('course'));
        const known = restoreInfo.taskCode && judgeContent.courses.some(course =>
            course.tasks.some(item => item.code === restoreInfo.taskCode));
        if (!hasDeepLink && known) setSelectedTaskCode(restoreInfo.taskCode);
        const time = new Date(restoreInfo.savedAt || Date.now()).toLocaleString('zh-TW', {hour12: false});
        setNotice(`已自動還原上次的程式（${time} 暫存）。如果要重新開始，請用「檔案 → 新建專案」。`);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [judgeContent, restoreInfo]);

    // 使用者選了某個題目後，才動態載入該題目所屬課程的完整資料（description/testCases等）。
    useEffect(() => {
        if (!judgeContent || !selectedTaskCode) {
            setTaskDetail(null);
            setTaskLoading(false);
            return;
        }
        let cancelled = false;
        setTaskLoading(true);
        judgeContent.findTaskByCode(selectedTaskCode).then(found => {
            if (!cancelled) {
                setTaskDetail(found);
                setTaskLoading(false);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [judgeContent, selectedTaskCode]);

    useEffect(() => {
        let cancelled = false;
        fetch(VISIT_COUNTER_URL, {method: 'POST'})
            .then(res => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
            .then(data => {
                if (!cancelled && typeof data.count === 'number') {
                    setVisitCount(data.count);
                }
            })
            .catch(() => {
                // 計數器打不到就靜靜放棄，不影響平台其他功能。
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const task = taskDetail ? taskDetail.task : null;
    const detailCourse = taskDetail ? taskDetail.course : null;

    // 暫存與存檔要知道目前在哪一題（畫重點依題號存）、有沒有載入過範例
    useEffect(() => {
        setDraftContext({taskCode: task ? task.code : null, demoLoaded});
    }, [task, demoLoaded]);

    useEffect(() => {
        if (!detailCourse || courseMode.courseCode === detailCourse.code) return;
        const hasDemo = detailCourse.tasks.some(item => item.loadable);
        setCourseMode({
            courseCode: detailCourse.code,
            mode: 'contest',
            lockReason: hasDemo ? '' : '這是測驗課程（沒有範例解答），只能使用競賽模式。'
        });
        if (!hasDemo) return;
        let cancelled = false;
        fetchContestLock(detailCourse.unlockCode || detailCourse.code).then(locked => {
            if (cancelled || !locked) return;
            setCourseMode(prev => (prev.courseCode === detailCourse.code ?
                {...prev, mode: 'contest', lockReason: '老師已將這門課設為測驗，只能使用競賽模式。'} :
                prev));
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [detailCourse]);

    const isContestMode = courseMode.mode === 'contest';

    const handleChangeMode = nextMode => {
        if (courseMode.lockReason || nextMode === courseMode.mode) return;
        setCourseMode(prev => ({...prev, mode: nextMode}));
        // 評分結果的顯示方式跟模式綁在一起，切換後清掉，避免學習模式的詳細比對留在競賽模式畫面上
        setGrading({isRunning: false, totalScore: null, maxScore: null, results: null, error: null});
        setDemoStatus(null);
    };
    const scaffoldUrl = taskDetail ? scaffoldUrlForCourse(taskDetail.course.code) : null;

    useEffect(() => {
        if (task) {
            setHistory(loadHistory(task.code));
            setActiveTab('description');
            setGrading({isRunning: false, totalScore: null, maxScore: null, results: null, error: null});
            setDemoStatus(null);
            // 安全性修正（2026-09-05）：這裡以前會把demoLoaded重設為false，但切換題目並不會清空
            // vm畫布（整個檔案只有handleLoadDemo會呼叫vm.loadProject）——若在這裡重設，學生可以
            // 載入範例→切到別題→切回來，畫布還是範例答案，但demoLoaded已顯示false，評分紀錄跟
            // GradingTab的警示banner都會消失，就能把範例答案偽裝成自己的評分結果。demoLoaded只
            // 能在畫布內容真的被替換的地方改（目前就是handleLoadDemo成功時設true），不能跟著
            // 「目前選哪一題」連動。
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedTaskCode]);

    const handleBackFromTask = () => {
        setViewingCourseCode(taskDetail?.course?.code || null);
        setSelectedTaskCode(null);
        setFullTaskOpen(false);
    };

    const handleOpenFullTask = () => setFullTaskOpen(true);
    const handleCloseFullTask = () => setFullTaskOpen(false);

    const handleLoadDemo = async () => {
        if (isContestMode) return;
        setDemoStatus('載入中…');
        try {
            const response = await fetch(task.answerProjectUrl);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const buffer = await response.arrayBuffer();
            await vm.loadProject(buffer);
            setDemoStatus('已載入範例答案，可以在左邊積木畫布查看。');
            setDemoLoaded(true);
            setDraftContext({demoLoaded: true});
            saveWorkDraftNow();
        } catch (err) {
            setDemoStatus(`載入失敗：${err && err.message ? err.message : String(err)}`);
        }
    };

    const handleRunGrading = async () => {
        saveWorkDraftNow();
        setGrading({isRunning: true, totalScore: null, maxScore: null, results: null, error: null});
        try {
            const {totalScore, maxScore, results} = await withVisibilityRestore(
                vm, () => gradeSubmission(vm, task.testCases)
            );
            setGrading({isRunning: false, totalScore, maxScore, results, error: null});
            setHistory(saveHistoryEntry(task.code, {totalScore, maxScore, timestamp: Date.now(), demoLoaded}));
        } catch (err) {
            setGrading({
                isRunning: false,
                totalScore: null,
                maxScore: null,
                results: null,
                error: err && err.message ? err.message : String(err)
            });
        }
    };

    if (!judgeContent) {
        return (
            <div className={styles.judgePanel}>
                <div className={styles.header}>
                    <div className={styles.headerLeft}>
                        <span className={styles.taskTitle}>osep-judge</span>
                    </div>
                </div>
                <div className={styles.tabContent}>
                    <p className={styles.placeholder}>題目資料載入中…</p>
                </div>
            </div>
        );
    }

    if (selectedTaskCode && !task) {
        return (
            <div className={styles.judgePanel}>
                <div className={styles.header}>
                    <div className={styles.headerLeft}>
                        <button
                            className={styles.backButton}
                            onClick={handleBackFromTask}
                        >
                            ← 上一頁
                        </button>
                        <span className={styles.taskTitle}>osep-judge</span>
                    </div>
                </div>
                <div className={styles.tabContent}>
                    <p className={styles.placeholder}>
                        {taskLoading ? '題目資料載入中…' : '找不到這個題目。'}
                    </p>
                </div>
            </div>
        );
    }

    if (!task) {
        // 外部題目：輸入框打的是外部題目代碼時，由 TaskList 呼叫；成功就把課程併進清單，回傳課程（失敗回傳 null）
        const handleLoadRemoteCourse = async code => {
            const course = await judgeContent.loadRemoteCourse(code);
            if (course) {
                setJudgeContent(prev => ({
                    ...prev,
                    courses: [...prev.courses.filter(item => item.code !== course.code), course]
                }));
            }
            return course;
        };

        // 2026-09-05：從題目詳情頁按「返回」回來時，viewingCourseCode會記著剛剛那一題的課程
        // 代碼——只要manifest裡找得到這個課程，就顯示該課程自己的題目清單，不要每次都砍回
        // 最上層的全部課程列表（見上面的handleBackFromTask）。
        const viewingCourse = viewingCourseCode
            ? judgeContent.courses.find(course => course.code === viewingCourseCode)
            : null;

        return (
            <div className={styles.judgePanel}>
                <div className={styles.header}>
                    <div className={styles.headerLeft}>
                        <span className={styles.taskTitle}>osep-judge</span>
                    </div>
                    <div className={styles.headerRight}>
                        {visitCount !== null && (
                            <span className={styles.visitCounter}>累計造訪次數：{visitCount}</span>
                        )}
                        <InkPadButton />
                    </div>
                </div>
                <NoticeBar
                    text={notice}
                    onClose={() => setNotice(null)}
                />
                {viewingCourse ? (
                    <CourseTaskList
                        course={viewingCourse}
                        onBack={() => setViewingCourseCode(null)}
                        onSelectTask={setSelectedTaskCode}
                    />
                ) : (
                    <TaskList
                        courses={judgeContent.courses}
                        onLoadRemoteCourse={handleLoadRemoteCourse}
                        onSelectTask={setSelectedTaskCode}
                    />
                )}
            </div>
        );
    }

    const scoreLabel = grading.totalScore === null ? '尚未評分' : `${grading.totalScore} / ${grading.maxScore}`;

    return (
        <div className={styles.judgePanel}>
            <div className={styles.header}>
                <div className={styles.headerLeft}>
                    <button
                        className={styles.backButton}
                        onClick={handleBackFromTask}
                    >
                        ← 上一頁
                    </button>
                    <span className={styles.taskTitle}>{task.title}</span>
                    {demoLoaded ? (
                        <span className={styles.headerDemoTag}>載入範例中</span>
                    ) : null}
                </div>
                <div className={styles.headerRight}>
                    {visitCount !== null && (
                        <span className={styles.visitCounter}>累計造訪次數：{visitCount}</span>
                    )}
                    <InkPadButton />
                    <span className={styles.scoreBadge}>{scoreLabel}</span>
                </div>
            </div>
            <NoticeBar
                text={notice}
                onClose={() => setNotice(null)}
            />
            <ModeSwitch
                lockReason={courseMode.lockReason}
                mode={courseMode.mode}
                onChange={handleChangeMode}
            />
            <div className={styles.tabBar}>
                {TABS.map(tab => (
                    <button
                        className={activeTab === tab.id ? styles.tabButtonActive : styles.tabButton}
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)}
                    >
                        {tab.label}
                    </button>
                ))}
            </div>
            {activeTab === 'description' && (
                <DescriptionTab
                    demoLoaded={demoLoaded}
                    demoStatus={demoStatus}
                    isContestMode={isContestMode}
                    scaffoldUrl={scaffoldUrl}
                    task={task}
                    onLoadDemo={handleLoadDemo}
                    onOpenFullTask={handleOpenFullTask}
                />
            )}
            {activeTab === 'selftest' && <SelfTestTab vm={vm} />}
            {activeTab === 'grading' && (
                <GradingTab
                    demoLoaded={demoLoaded}
                    grading={grading}
                    isContestMode={isContestMode}
                    onRunGrading={handleRunGrading}
                />
            )}
            {activeTab === 'history' && <HistoryTab history={history} />}
            {fullTaskOpen ? (
                <FullTaskModal
                    task={task}
                    onClose={handleCloseFullTask}
                />
            ) : null}
        </div>
    );
};

JudgePanel.propTypes = {
    vm: PropTypes.instanceOf(VM).isRequired
};

export default JudgePanel;
