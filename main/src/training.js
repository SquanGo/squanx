import { ensureFeatureModules, openDevtoolFullscreen } from './moduleLoader.js';
import { expandCompactAlgset, extractAlgsetMetadata } from './algsetCodec.js';
import {
    loadLargeValues,
    readLocalJSON,
    readLocalString,
    saveLargeValue,
    saveLargeValues,
    writeLocalJSON,
    writeLocalString
} from './persistence.js';

const COMMAND_REFERENCE_URL = 'https://github.com/Abid-speedcuber/squanx/blob/ESmodule-build/docs/algset-script-command.md';

// Application State
const AppState = {
    selectedCases: [],
    selectedCasesByAlgset: {},
    caseTreeExpandedByAlgset: {},
    currentScramble: null,
    previousScramble: null,
    scrambleHistory: [],
    timerState: 'idle', // idle, preparing, running
    timerStart: 0,
    timerElapsed: 0,
    holdStart: 0,
    removeLastConsumedKey: '',
    drillPoolByAlgset: {}, // Cases selected when the drill started: { algsetName: [{ _path }] }
    drillTimes: [], // Seconds of the cases solved in the current drill
    drillLast: null, // Last case removed by the drill (for "Undo last")
    drillComplete: false,
    drillSummary: '', // e.g. "72 cases · avg 2.96s", shown in place of the scramble when the drill ends
    trainingJSONs: {}, // Multiple training JSONs: { name: data }
    trainingJSONMetadata: {}, // Root-level controls and import metadata by algset name.
    activeTrainingJSON: null, // Currently selected training JSON
    developingJSONs: {}, // Multiple developing JSONs for JSON creator
    developingJSONMetadata: {}, // Metadata by devtool root name.
    activeDevelopingJSON: 'default', // Currently selected root in JSON creator
    sessionTimes: {}, // { algsetName: [{caseName: string, time: number}] }
    caseIconModesByAlgset: {},
    settings: {
        visualizationSize: 200,
        theme: 'dark', // 'light' or 'dark'
        startingCueDuration: 0.2, // Duration in seconds (0.0 to 0.5)
        caseIconMode: 'both', // none, top, bottom, both
        drillMode: false, // Drill: each case disappears from the selection once solved
        stackmatEnabled: false, // Read a Stackmat timer through the audio input
        stackmatDeviceId: '', // Preferred audio input device ('' = browser default)
        statsLights: true, // Color coding of the cases
        statsLightMode: 'sd', // 'sd' = consistency (std-dev of the last solves), 'time' = average time
        lightGreenSd: 0.3, // Std-dev (s) at or below this = green
        lightRedSd: 0.6, // Std-dev (s) above this = red (in between = yellow)
        lightGreenTime: 3, // Average time (s) at or below this = green
        lightRedTime: 5, // Average time (s) above this = red (in between = yellow)
        lightTimeWindow: 0, // Solves used for the average in 'time' mode (0 = all of them)
        statsSort: 'slowest', // slowest | fastest | consistency | solves | name
        statsBar: 'all' // all | solved | flipped | split: how solves are counted by bar state
    }
};

let caseIconRenderer = null;
let caseIconRendererPromise = null;

const defaultTrainingJSONCache = {};

// Utility Functions (shared with devtool.js)
function showFloatingMessage(message, type = 'info', duration = 3000) {
    const existing = document.querySelector('.floating-message');
    if (existing) existing.remove();
    
    const msg = document.createElement('div');
    msg.className = `floating-message ${type}`;
    msg.textContent = message;
    document.body.appendChild(msg);
    
    setTimeout(() => {
        msg.style.animation = 'slideDown 0.3s ease-out reverse';
        setTimeout(() => msg.remove(), 300);
    }, duration);
}

function showConfirmationModal(title, message, onConfirm, onCancel = null) {
    const modal = document.createElement('div');
    modal.className = 'modal active confirmation-modal';
    modal.style.zIndex = '100001';
    modal.innerHTML = `
        <div class="modal-content">
            <div class="modal-header">
                <h2>${title}</h2>
            </div>
            <div class="modal-body">
                <p>${message}</p>
                <div class="button-group">
                    <button class="btn btn-secondary" id="confirmCancelBtn">Cancel</button>
                    <button class="btn btn-primary" id="confirmOkBtn">OK</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    
    document.getElementById('confirmOkBtn').onclick = () => {
        modal.remove();
        if (onConfirm) onConfirm();
    };
    
    document.getElementById('confirmCancelBtn').onclick = () => {
        modal.remove();
        if (onCancel) onCancel();
    };
    
    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
            if (onCancel) onCancel();
        }
    });
}

function formatScrambleDisplay(scramble) {
    const text = String(scramble || '').trim();
    if (!text || /^(solver|error)/i.test(text)) return text;
    const tokens = text.match(/\/|\(?\s*-?\d+\s*,\s*-?\d+\s*\)?/g);
    if (!tokens) return text;
    return tokens
        .map((token) => token === '/' ? '/' : token.replace(/[()]/g, '').replace(/\s+/g, '').replace(',', ','))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatTrainingPathLabel(path, fallback = '') {
    return String(path || '')
        .split('.')
        .filter(Boolean)
        .join(' > ') || fallback || 'Unknown case';
}

function isRecoverableSolverRandomizationError(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return message.includes("reading 'shift'")
        || message.includes('property "shift"')
        || message.includes("property 'shift'")
        || message.includes('.shift');
}

function cleanSolverErrorMessage(error) {
    return String(error?.message || error || 'Unknown solver error').replace(/^(solver error:\s*)+/i, '');
}

async function ensureCaseIconRenderer() {
    if (caseIconRenderer) return caseIconRenderer;
    if (!caseIconRendererPromise) {
        caseIconRendererPromise = import('./draw-scramble.js').then((module) => {
            caseIconRenderer = module.visualizeFromHexCodePlease || null;
            return caseIconRenderer;
        }).catch((error) => {
            console.error('Could not load case icon renderer:', error);
            caseIconRenderer = null;
            return null;
        });
    }
    return caseIconRendererPromise;
}

// Default algset structure
const DEFAULT_ALGSET = {
    "New Folder": {
        "New Case": {
            "caseName": "New Case",
            "inputTop": "RRRRRRRRRRRR",
            "inputBottom": "RRRRRRRRRRRR",
            "equator": ["/", "|"],
            "parity": ["on"],
            "constraints": {},
            "auf": ["U0"],
            "adf": ["D0"],
            "rul": [0],
            "rdl": [0],
            "alg": ""
        }
    }
};

const DEFAULT_TRAINING_ALGSETS = [
    { id: 'lin-sb', file: 'SB.json', name: 'SB', label: 'Second Block', category: 'Lin', author: 'Amalogu', /*info: { text: 'extra information to be added' }*/ },
    { id: 'lin-rsb', file: 'rsb.json', name: 'RSB', label: 'Ricci\'s Second Block', category: 'Lin', author: 'Amalogu'},
    { id: 'lin-pll-plus-1', file: 'pll-plus-1.json', name: 'PLL+1', label: 'PLL+1', category: 'Lin', author: 'Amalogu'},
    { id: 'lin-opll-plus-1', file: 'opll-1.json', name: 'OPLL+1', label: 'OPLL+1', category: 'Lin', author: 'Amalogu'},
    { id: 'lin-m2-pll', file: 'linm2pll.json', name: 'PLL+M2', label: 'PLL+M2', category: 'Lin', author: 'Woofle'},
    { id: 'eocp', file: 'EOCP.json', name: 'EOCP', label: 'EOCP', category: 'Other', author: 'Abid'}
];

const DEFAULT_ALGSET_BASE_PATH = './default-algset/';
const DEFAULT_ALGSET_ASSET_VERSION = typeof globalThis.__SQ1_BUILD_ID__ === 'string' ? globalThis.__SQ1_BUILD_ID__ : 'dev';
const DEVELOPING_ROOT_NAMES_KEY = 'sq1DevelopingRootNames';
const LEGACY_DEFAULT_ALGSET_IDS = Object.freeze({
    'Lin- PLL+1': 'lin-pll-plus-1',
    PLLPlus1: 'lin-pll-plus-1',
    'PLL+1': 'lin-pll-plus-1',
    'Lin- OPLL+1': 'lin-opll-plus-1',
    OPLLPlus1: 'lin-opll-plus-1',
    'OPLL+1': 'lin-opll-plus-1',
    'Lin- SB': 'lin-sb',
    SB: 'lin-sb',
    'Lin- RSB': 'lin-rsb',
    RSB: 'lin-rsb',
    'Lin-M2+PLL': 'lin-m2-pll',
    'M2+PLL': 'lin-m2-pll',
    EOCP: 'eocp'
});
const USER_CONTROL_SECTIONS = Object.freeze({
    middleLayer: {
        label: 'Middle Layer',
        columns: 2,
        options: [
            { id: 'middle:/', key: 'middleLayer', value: '/', label: 'flipped', valueType: 'string' },
            { id: 'middle:|', key: 'middleLayer', value: '|', label: 'solved', valueType: 'string' }
        ]
    },
    preAbf: {
        label: 'Pre-ABF',
        columns: 6,
        options: [
            ...[-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6].map((value) => ({ id: `RUL:${value}`, key: 'RUL', value, label: String(value), group: 'Pre AUF', valueType: 'number' })),
            ...[-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6].map((value) => ({ id: `RDL:${value}`, key: 'RDL', value, label: String(value), group: 'Pre ADF', valueType: 'number' }))
        ]
    },
    postAbf: {
        label: 'Post-ABF',
        columns: 4,
        options: [
            ...['U0', 'U', 'U2', "U'"].map((value) => ({ id: `AUF:${value}`, key: 'AUF', value, label: value, group: 'Post AUF', valueType: 'string' })),
            ...['D0', 'D', 'D2', "D'"].map((value) => ({ id: `ADF:${value}`, key: 'ADF', value, label: value, group: 'Post ADF', valueType: 'string' }))
        ]
    }
});

function getDevelopingRootKey(name) {
    return `sq1DevelopingRoot:${name}`;
}

function getDefaultTrainingAlgset(identifier) {
    const key = String(identifier || '');
    const legacyId = LEGACY_DEFAULT_ALGSET_IDS[key] || key;
    return DEFAULT_TRAINING_ALGSETS.find((item) => item.name === key || item.id === legacyId) || null;
}

function isDefaultTrainingAlgset(name) {
    return Boolean(getDefaultTrainingAlgset(name));
}

function getImportedTrainingAlgsetNames() {
    return Object.keys(AppState.trainingJSONs).filter((name) => !isDefaultTrainingAlgset(name));
}

function getTrainingMetadataKey(name = AppState.activeTrainingJSON) {
    return getDefaultTrainingAlgset(name)?.id || name || '';
}

function getTrainingJSONData(name) {
    const defaultAlgset = getDefaultTrainingAlgset(name);
    if (defaultAlgset) return defaultTrainingJSONCache[defaultAlgset.name] || defaultTrainingJSONCache[defaultAlgset.id] || null;
    return AppState.trainingJSONs[name] || null;
}

function getFirstAvailableTrainingAlgsetName() {
    return getImportedTrainingAlgsetNames()[0] || null;
}

function getAlgsetDisplayLabel(name) {
    return getDefaultTrainingAlgset(name)?.label || name || 'Select Algset';
}

function getUniqueImportedTrainingAlgsetName(baseName) {
    const fallback = String(baseName || 'My algset').trim() || 'My algset';
    if (!AppState.trainingJSONs[fallback] && !isDefaultTrainingAlgset(fallback)) return fallback;
    let counter = 1;
    let name = `${fallback} ${counter}`;
    while (AppState.trainingJSONs[name] || isDefaultTrainingAlgset(name)) {
        counter += 1;
        name = `${fallback} ${counter}`;
    }
    return name;
}

function removeDefaultAlgsetsFromImportedStorage() {
    let removed = false;
    for (const name of Object.keys(AppState.trainingJSONs)) {
        const metadataKey = getTrainingMetadataKey(name);
        const metadata = AppState.trainingJSONMetadata[metadataKey] || AppState.trainingJSONMetadata[name] || {};
        const defaultByName = getDefaultTrainingAlgset(name);
        const defaultByMetadata = getDefaultTrainingAlgset(metadata.defaultAlgsetId);
        if (defaultByName || defaultByMetadata) {
            delete AppState.trainingJSONs[name];
            if (!defaultByName || metadataKey === name) delete AppState.trainingJSONMetadata[metadataKey];
            delete AppState.trainingJSONMetadata[name];
            removed = true;
        }
    }
    return removed;
}

function hasAlgsetInfo(name) {
    const info = getDefaultTrainingAlgset(name)?.info;
    return Boolean(info && (info.text || (Array.isArray(info.links) && info.links.length)));
}

function getDefaultAlgsetGroups() {
    const groups = [];
    const groupMap = new Map();
    for (const algset of DEFAULT_TRAINING_ALGSETS) {
        const groupName = algset.category || 'Default';
        if (!groupMap.has(groupName)) {
            const group = { name: groupName, items: [] };
            groupMap.set(groupName, group);
            groups.push(group);
        }
        groupMap.get(groupName).items.push(algset);
    }
    return groups;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function cloneJSON(value) {
    return JSON.parse(JSON.stringify(value));
}

function getSectionOptionIds(section) {
    return (USER_CONTROL_SECTIONS[section]?.options || []).map((option) => option.id);
}

function normalizeUserControlIds(section, values) {
    const valid = new Set(getSectionOptionIds(section));
    if (!Array.isArray(values)) return [];
    return [...new Set(values.map(String).filter((value) => valid.has(value)))];
}

function getLegacyOverrideIds(section, override) {
    if (override === undefined || override === null || override === 'default') return [];
    const values = Array.isArray(override) ? override : [override];
    const valueSet = new Set(values.map(String));
    return (USER_CONTROL_SECTIONS[section]?.options || [])
        .filter((option) => valueSet.has(String(option.value)))
        .map((option) => option.id);
}

function normalizeUserControlSection(section, value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const selectedSource = Array.isArray(source.selected) ? source.selected : getLegacyOverrideIds(section, source.override);
    const allowed = Array.isArray(source.allowed) ? normalizeUserControlIds(section, source.allowed) : getSectionOptionIds(section);
    return {
        enabled: Boolean(source.enabled),
        allowed,
        selected: normalizeUserControlIds(section, selectedSource)
    };
}

function normalizeAlgsetMetadata(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const controls = source.userControls && typeof source.userControls === 'object' ? source.userControls : {};
    const metadata = {
        userControls: {
            middleLayer: normalizeUserControlSection('middleLayer', controls.middleLayer),
            preAbf: normalizeUserControlSection('preAbf', controls.preAbf),
            postAbf: normalizeUserControlSection('postAbf', controls.postAbf)
        }
    };
    if (source.defaultAlgsetId) metadata.defaultAlgsetId = String(source.defaultAlgsetId);
    return metadata;
}

function mergeDefaultAlgsetMetadata(defaultMetadata, storedMetadata, defaultAlgsetId) {
    const base = normalizeAlgsetMetadata(defaultMetadata);
    const stored = normalizeAlgsetMetadata(storedMetadata);
    for (const section of Object.keys(base.userControls)) {
        base.userControls[section].selected = normalizeUserControlIds(section, stored.userControls[section]?.selected || []);
    }
    base.defaultAlgsetId = defaultAlgsetId;
    return base;
}

function hasEnabledUserControls(metadata) {
    const controls = normalizeAlgsetMetadata(metadata).userControls;
    return Object.values(controls).some((control) => control.enabled);
}

function getTrainingAlgsetMetadata(name = AppState.activeTrainingJSON) {
    const key = getTrainingMetadataKey(name);
    return normalizeAlgsetMetadata(AppState.trainingJSONMetadata[key] || AppState.trainingJSONMetadata[name]);
}

function saveTrainingMetadata() {
    saveLargeValue('sq1TrainingJSONMetadata', AppState.trainingJSONMetadata);
}

function getUserControlOptionConfig(section) {
    return USER_CONTROL_SECTIONS[section] || null;
}

function applyUserControlOverrides(config) {
    const controls = getTrainingAlgsetMetadata().userControls;
    for (const [section, control] of Object.entries(controls)) {
        if (!control.enabled || !control.selected.length) continue;
        const optionConfig = getUserControlOptionConfig(section);
        if (!optionConfig) continue;
        const allowed = new Set(control.allowed);
        const selected = new Set(control.selected.filter((id) => allowed.has(id)));
        const valuesByKey = new Map();
        for (const option of optionConfig.options) {
            if (!selected.has(option.id)) continue;
            const value = option.valueType === 'number' ? Number(option.value) : String(option.value);
            if (!valuesByKey.has(option.key)) valuesByKey.set(option.key, []);
            valuesByKey.get(option.key).push(value);
        }
        for (const [key, values] of valuesByKey.entries()) config[key] = values;
    }
    return config;
}

async function fetchDefaultAlgsetData(name) {
    const algset = getDefaultTrainingAlgset(name);
    if (!algset) return null;
    const url = `${DEFAULT_ALGSET_BASE_PATH}${algset.file}?v=${encodeURIComponent(DEFAULT_ALGSET_ASSET_VERSION)}`;
    const response = await fetch(url, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
}

async function ensureDefaultTrainingAlgset(name) {
    const algset = getDefaultTrainingAlgset(name);
    if (!algset) return null;
    if (defaultTrainingJSONCache[algset.name]) return defaultTrainingJSONCache[algset.name];
    const data = await fetchDefaultAlgsetData(algset.name);
    if (!data) return null;
    AppState.trainingJSONMetadata[algset.id] = mergeDefaultAlgsetMetadata(
        extractAlgsetMetadata(data),
        AppState.trainingJSONMetadata[algset.id] || AppState.trainingJSONMetadata[algset.name],
        algset.id
    );
    delete AppState.trainingJSONs[algset.name];
    delete AppState.trainingJSONMetadata[algset.name];
    defaultTrainingJSONCache[algset.name] = expandCompactAlgset(data);
    return defaultTrainingJSONCache[algset.name];
}

// Load training JSONs from IndexedDB, with one-time localStorage migration.
function loadTrainingJSONs(persisted = {}) {
    const saved = persisted.sq1TrainingJSONs;
    if (saved && typeof saved === 'object') {
        AppState.trainingJSONs = saved;
        AppState.trainingJSONMetadata = persisted.sq1TrainingJSONMetadata && typeof persisted.sq1TrainingJSONMetadata === 'object'
            ? persisted.sq1TrainingJSONMetadata
            : {};
        for (const [name, data] of Object.entries(AppState.trainingJSONs)) {
            const metadataKey = getTrainingMetadataKey(name);
            AppState.trainingJSONMetadata[metadataKey] = normalizeAlgsetMetadata({
                ...extractAlgsetMetadata(data),
                ...(AppState.trainingJSONMetadata[metadataKey] || {}),
                ...(AppState.trainingJSONMetadata[name] || {})
            });
            if (metadataKey !== name) delete AppState.trainingJSONMetadata[name];
            AppState.trainingJSONs[name] = expandCompactAlgset(data);
        }
        const removedDefaultCopies = removeDefaultAlgsetsFromImportedStorage();
        if (removedDefaultCopies) {
            saveLargeValue('sq1TrainingJSONs', AppState.trainingJSONs);
            saveTrainingMetadata();
        }
    }

    const activeJSON = readLocalString('sq1ActiveTrainingJSON', '');
    const activeDefault = getDefaultTrainingAlgset(activeJSON);
    if (activeDefault) {
        AppState.activeTrainingJSON = activeDefault.name;
    } else if (activeJSON && AppState.trainingJSONs[activeJSON]) {
        AppState.activeTrainingJSON = activeJSON;
    } else if (Object.keys(AppState.trainingJSONs).length > 0) {
        AppState.activeTrainingJSON = Object.keys(AppState.trainingJSONs)[0];
    }
}

// Save training JSONs off the UI thread.
function saveTrainingJSONs() {
    saveLargeValue('sq1TrainingJSONs', AppState.trainingJSONs);
    saveTrainingMetadata();
    if (AppState.activeTrainingJSON) {
        writeLocalString('sq1ActiveTrainingJSON', AppState.activeTrainingJSON);
    } else {
        writeLocalString('sq1ActiveTrainingJSON', '');
    }
}

function getTrainingCaseByPath(tree, path) {
    let current = tree;
    for (const part of String(path || '').split('.')) current = current?.[part];
    return current?.caseName !== undefined ? current : null;
}

function buildSelectedCasesForAlgset(name, paths = null) {
    const tree = getTrainingJSONData(name);
    if (!tree) return [];
    const casePaths = paths || getCasePaths(tree);
    return casePaths
        .map((path) => {
            const item = getTrainingCaseByPath(tree, path);
            return item ? { ...item, _path: path, _jsonName: name } : null;
        })
        .filter(Boolean);
}

function activateTrainingJSON(name, options = {}) {
    const { selectAllWhenMissing = true } = options;
    const tree = getTrainingJSONData(name);
    if (!name || !tree) return false;
    AppState.activeTrainingJSON = name;
    const savedSelection = AppState.selectedCasesByAlgset[name];
    if (Array.isArray(savedSelection)) {
        AppState.selectedCases = savedSelection
            .map((item) => {
                const path = item?._path;
                const current = getTrainingCaseByPath(tree, path);
                return current ? { ...current, _path: path, _jsonName: name } : null;
            })
            .filter(Boolean);
    } else {
        AppState.selectedCases = selectAllWhenMissing ? buildSelectedCasesForAlgset(name) : [];
    }
    reconcileDrillForActiveAlgset();
    saveTrainingJSONs();
    saveSelectedCases();
    return true;
}

function importTrainingJSONData(name, data, options = {}) {
    const { activate = true, selectAll = true, metadata = null } = options;
    const storageName = isDefaultTrainingAlgset(name) ? getUniqueImportedTrainingAlgsetName(`${name} copy`) : name;
    AppState.trainingJSONMetadata[getTrainingMetadataKey(storageName)] = normalizeAlgsetMetadata(metadata || extractAlgsetMetadata(data));
    AppState.trainingJSONs[storageName] = expandCompactAlgset(data);
    AppState.selectedCasesByAlgset[storageName] = selectAll ? buildSelectedCasesForAlgset(storageName) : [];
    if (activate || !AppState.activeTrainingJSON) activateTrainingJSON(storageName, { selectAllWhenMissing: selectAll });
    saveTrainingJSONs();
    saveSelectedCases();
    return storageName;
}

// Load developing roots from per-root IndexedDB records, with legacy fallback.
async function loadDevelopingJSONs(persisted = {}) {
    const rootNames = Array.isArray(persisted[DEVELOPING_ROOT_NAMES_KEY]) ? persisted[DEVELOPING_ROOT_NAMES_KEY] : null;
    if (rootNames?.length) {
        const rootValues = await loadLargeValues(rootNames.map(getDevelopingRootKey));
        AppState.developingJSONs = {};
        AppState.developingJSONMetadata = persisted.sq1DevelopingJSONMetadata && typeof persisted.sq1DevelopingJSONMetadata === 'object'
            ? persisted.sq1DevelopingJSONMetadata
            : {};
        for (const rootName of rootNames) {
            const rootValue = rootValues[getDevelopingRootKey(rootName)];
            if (rootValue && typeof rootValue === 'object') AppState.developingJSONs[rootName] = rootValue;
            AppState.developingJSONMetadata[rootName] = normalizeAlgsetMetadata(AppState.developingJSONMetadata[rootName]);
        }
    } else if (persisted.sq1DevelopingJSONs && typeof persisted.sq1DevelopingJSONs === 'object') {
        AppState.developingJSONs = persisted.sq1DevelopingJSONs;
        AppState.developingJSONMetadata = persisted.sq1DevelopingJSONMetadata && typeof persisted.sq1DevelopingJSONMetadata === 'object'
            ? persisted.sq1DevelopingJSONMetadata
            : {};
        saveDevelopingJSONs();
    }

    if (!Object.keys(AppState.developingJSONs).length) {
        AppState.developingJSONs = { 'default': DEFAULT_ALGSET };
        saveDevelopingJSONs();
    }

    const activeRoot = readLocalString('sq1ActiveDevelopingJSON', '');
    if (activeRoot && AppState.developingJSONs[activeRoot]) {
        AppState.activeDevelopingJSON = activeRoot;
    }
}

// Save all developing roots. Prefer saveDevelopingRoot for high-frequency edits.
function saveDevelopingJSONs() {
    const rootNames = Object.keys(AppState.developingJSONs);
    const values = Object.fromEntries(rootNames.map((name) => [getDevelopingRootKey(name), AppState.developingJSONs[name]]));
    values[DEVELOPING_ROOT_NAMES_KEY] = rootNames;
    values.sq1DevelopingJSONMetadata = AppState.developingJSONMetadata;
    saveLargeValues(values);
    writeLocalString('sq1ActiveDevelopingJSON', AppState.activeDevelopingJSON);
}

function saveDevelopingRoot(rootName = AppState.activeDevelopingJSON, tree = AppState.developingJSONs[rootName]) {
    if (!rootName || !tree) return;
    AppState.developingJSONs[rootName] = tree;
    saveLargeValues({
        [getDevelopingRootKey(rootName)]: tree,
        [DEVELOPING_ROOT_NAMES_KEY]: Object.keys(AppState.developingJSONs),
        sq1DevelopingJSONMetadata: AppState.developingJSONMetadata
    });
    writeLocalString('sq1ActiveDevelopingJSON', AppState.activeDevelopingJSON);
}

// Load selected cases from IndexedDB.
function loadSelectedCases(persisted = {}) {
    if (persisted.sq1SelectedCasesByAlgset && typeof persisted.sq1SelectedCasesByAlgset === 'object') {
        AppState.selectedCasesByAlgset = persisted.sq1SelectedCasesByAlgset || {};
    }

    if (Array.isArray(persisted.sq1SelectedCases) && Object.keys(AppState.selectedCasesByAlgset).length === 0 && AppState.activeTrainingJSON) {
        AppState.selectedCasesByAlgset[AppState.activeTrainingJSON] = persisted.sq1SelectedCases;
    }

    if (AppState.activeTrainingJSON) activateTrainingJSON(AppState.activeTrainingJSON, { selectAllWhenMissing: true });
}

// Load last screen state
function loadLastScreen() {
    const lastScreen = readLocalString('sq1LastScreen', '');
    return lastScreen || 'training';
}

// Save last screen state
function saveLastScreen(screen) {
    writeLocalString('sq1LastScreen', screen);
}

// Save selected cases off the UI thread.
let selectedCasesSaveTimer = null;

function syncSelectedCasesForActiveAlgset() {
    if (AppState.activeTrainingJSON) {
        AppState.selectedCasesByAlgset[AppState.activeTrainingJSON] = AppState.selectedCases;
    }
}

function saveSelectedCases() {
    syncSelectedCasesForActiveAlgset();
    saveLargeValues({
        sq1SelectedCasesByAlgset: AppState.selectedCasesByAlgset,
        sq1SelectedCases: AppState.selectedCases
    });
}

function scheduleSelectedCasesSave() {
    syncSelectedCasesForActiveAlgset();
    clearTimeout(selectedCasesSaveTimer);
    selectedCasesSaveTimer = setTimeout(() => {
        selectedCasesSaveTimer = null;
        saveSelectedCases();
    }, 250);
}

function loadCaseTreeExpandedState(persisted = {}) {
    if (persisted.sq1CaseTreeExpandedByAlgset && typeof persisted.sq1CaseTreeExpandedByAlgset === 'object') {
        AppState.caseTreeExpandedByAlgset = persisted.sq1CaseTreeExpandedByAlgset || {};
    }
}

function saveCaseTreeExpandedState() {
    saveLargeValue('sq1CaseTreeExpandedByAlgset', AppState.caseTreeExpandedByAlgset);
}

// Load session times from IndexedDB.
function loadSessionTimes(persisted = {}) {
    if (persisted.sq1SessionTimes && typeof persisted.sq1SessionTimes === 'object') {
        AppState.sessionTimes = persisted.sq1SessionTimes;
    }
}

// Save session times off the UI thread.
function saveSessionTimes() {
    saveLargeValue('sq1SessionTimes', AppState.sessionTimes);
}

function getValidCaseIconMode(mode) {
    return ['none', 'top', 'bottom', 'both'].includes(mode) ? mode : 'both';
}

function loadCaseIconModes(persisted = {}) {
    if (persisted.sq1CaseIconModesByAlgset && typeof persisted.sq1CaseIconModesByAlgset === 'object') {
        AppState.caseIconModesByAlgset = Object.fromEntries(
            Object.entries(persisted.sq1CaseIconModesByAlgset)
                .filter(([, value]) => typeof value === 'string')
                .map(([name, value]) => [name, getValidCaseIconMode(value)])
        );
    }
}

function saveCaseIconModes() {
    saveLargeValue('sq1CaseIconModesByAlgset', AppState.caseIconModesByAlgset);
}

// Load settings from localStorage
function loadSettings() {
    const settings = readLocalJSON('sq1Settings', null);
    if (settings) AppState.settings = { ...AppState.settings, ...settings };
    const pools = readLocalJSON('sq1DrillPools', null);
    if (pools && typeof pools === 'object') AppState.drillPoolByAlgset = pools;
}

// Save settings to localStorage
function saveSettings() {
    writeLocalJSON('sq1Settings', AppState.settings);
}

// Apply theme to body
function applyTheme() {
    document.body.className = `theme-${AppState.settings.theme}`;
}

// Initialize app
async function initApp() {
    loadSettings();
    if (AppState.settings.stackmatEnabled) void startStackmat();
    const persisted = await loadLargeValues();
    loadTrainingJSONs(persisted);
    await loadDevelopingJSONs(persisted);
    loadCaseTreeExpandedState(persisted);
    if (isDefaultTrainingAlgset(AppState.activeTrainingJSON)) {
        await ensureDefaultTrainingAlgset(AppState.activeTrainingJSON);
    }
    loadSelectedCases(persisted);
    loadSessionTimes(persisted);
    loadCaseIconModes(persisted);
    applyTheme();
    
    const lastScreen = loadLastScreen();
    if (lastScreen === 'jsonCreator') {
        await openDevtoolFullscreen();
        return 'devtool';
    } else {
        saveLastScreen('training');
        renderApp();
        return 'trainer';
    }
}

// Get initial timer display value
function getInitialTimerDisplay() {
    if (AppState.selectedCases.length === 0) return '--:--';

    if (AppState.activeTrainingJSON && AppState.sessionTimes[AppState.activeTrainingJSON]) {
        const times = AppState.sessionTimes[AppState.activeTrainingJSON];
        if (times.length > 0) {
            const lastTime = times[times.length - 1].time;
            return lastTime.toFixed(2);
        }
    }
    return '0.00';
}

function getScrambleCaseKey(scramble) {
    if (!scramble) return '';
    const jsonName = scramble._jsonName || AppState.activeTrainingJSON || '';
    const path = scramble._path || '';
    if (path) return `${jsonName}:${path}`;
    return `${jsonName}:name:${scramble.caseName || ''}`;
}

function getSelectedCaseKey(item) {
    if (!item) return '';
    const jsonName = item._jsonName || AppState.activeTrainingJSON || '';
    const path = item._path || '';
    if (path) return `${jsonName}:${path}`;
    return `${jsonName}:name:${item.caseName || ''}`;
}

function canRemoveLastSolve() {
    if (AppState.settings.drillMode) return Boolean(AppState.drillLast);
    const key = getScrambleCaseKey(AppState.previousScramble);
    return Boolean(key)
        && AppState.removeLastConsumedKey !== key
        && AppState.selectedCases.some((item) => getSelectedCaseKey(item) === key);
}

function trainerIconSprite() {
    return `
        <svg aria-hidden="true" style="display:none">
            <symbol id="rail-icon-drill" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></symbol>
            <symbol id="rail-icon-stats" viewBox="0 0 24 24"><line x1="6" y1="19" x2="6" y2="11"/><line x1="12" y1="19" x2="12" y2="5"/><line x1="18" y1="19" x2="18" y2="14"/><line x1="3" y1="20" x2="21" y2="20"/></symbol>
            <symbol id="rail-icon-cases" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></symbol>
            <symbol id="rail-icon-help" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.8.4-1 .9-1 1.7"/><line x1="12" y1="17" x2="12" y2="17"/></symbol>
            <symbol id="rail-icon-settings" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09A1.65 1.65 0 0 0 19.4 15z"/></symbol>
            <symbol id="rail-icon-import" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></symbol>
            <symbol id="rail-icon-export" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></symbol>
            <symbol id="rail-icon-devtool" viewBox="0 0 24 24"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/><path d="m14.5 4-5 16"/></symbol>
            <symbol id="rail-icon-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="12" y1="7" x2="12" y2="7"/></symbol>
            <symbol id="icon-lightbulb" viewBox="0 0 24 24"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M8.5 14.5c-1.6-1.1-2.5-2.9-2.5-4.8A6 6 0 0 1 18 9.7c0 1.9-.9 3.7-2.5 4.8-.6.4-.9 1-.9 1.7V17H9.4v-.8c0-.7-.3-1.3-.9-1.7z"/></symbol>
        </svg>
    `;
}

function railButton(action, icon, label, active = false) {
    return `
        <button class="rail-btn${active ? ' active' : ''}" data-action="${action}" data-tip="${label}" aria-label="${label}">
            <span class="rail-btn-icon">
                <svg width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><use href="#${icon}"/></svg>
            </span>
            <span class="rail-btn-label">${label}</span>
        </button>
    `;
}

// Render main app structure
function renderApp() {
    const app = document.getElementById('app');
    const hasActiveAlgset = Boolean(AppState.activeTrainingJSON);
    const hasSelectedCases = AppState.selectedCases.length > 0;
    const drillDone = hasActiveAlgset && !hasSelectedCases && AppState.settings.drillMode && AppState.drillComplete;
    const scramblePrompt = !hasActiveAlgset
        ? 'Select algset to train'
        : drillDone
            ? `Drill complete${AppState.drillSummary ? ` · ${AppState.drillSummary}` : ''} · tap to restart`
            : !hasSelectedCases
            ? 'Select cases to train'
            : 'Scramble will show up here';
    const currentScramble = escapeHtml(AppState.currentScramble?.scramble || scramblePrompt);
    const previousScramble = AppState.previousScramble
        ? escapeHtml(`${AppState.previousScramble.scramble} (${AppState.previousScramble.pathLabel || AppState.previousScramble.caseName || 'Unknown case'})`)
        : 'Last scramble will show up here';
    const activeAlgset = escapeHtml(getAlgsetDisplayLabel(AppState.activeTrainingJSON));
    const removeLastDisabled = canRemoveLastSolve() ? '' : 'disabled';
    const algsetInfoButton = hasAlgsetInfo(AppState.activeTrainingJSON)
        ? railButton('algset-info', 'rail-icon-info', 'Algset info')
        : '';
    const hasUserControls = hasEnabledUserControls(getTrainingAlgsetMetadata(AppState.activeTrainingJSON));
    const userControlButton = hasUserControls
        ? `<button class="algset-settings-btn" id="algsetUserControlsBtn" aria-label="Algset controls" title="Algset controls">
            <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><use href="#rail-icon-settings"/></svg>
        </button>`
        : '';
    const scrambleAction = !hasActiveAlgset ? 'select-algset' : drillDone ? 'restart-drill' : !hasSelectedCases ? 'select-cases' : '';
    const scrambleActionClass = scrambleAction ? ' scramble-action' : '';

    app.innerHTML = `
        ${trainerIconSprite()}
        <div class="trainer-shell">
            <div class="navbar">
                <div class="nav-left">
                    <span class="squango" id="squango-home"><span class="squango-sq">Squan</span><span class="squango-go">Go</span></span>
                </div>
                <div class="nav-center-group">
                    <button class="nav-center algset-select-btn" id="selectAlgsetBtn" aria-haspopup="dialog">
                        <span>${activeAlgset}</span>
                        <span class="algset-select-arrow" aria-hidden="true">▾</span>
                    </button>
                    ${userControlButton}
                </div>
                <div class="nav-spacer">
                    <span class="case-count" id="caseCount">${getCaseCountLabel()}</span>
                </div>
            </div>

            <div class="trainer-main">
                <nav class="rail collapsed hidden-mobile" id="rail">
                    <button class="rail-toggle" id="rail-toggle" data-tip="Expand" aria-label="Toggle sidebar">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>
                    </button>
                    <div class="rail-actions">
                        ${railButton('cases', 'rail-icon-cases', 'Case selector')}
                        ${railButton('drill', 'rail-icon-drill', 'Drill mode', AppState.settings.drillMode)}
                        ${railButton('stats', 'rail-icon-stats', 'Case stats')}
                        ${railButton('help', 'rail-icon-help', 'Help')}
                        ${railButton('settings', 'rail-icon-settings', 'Settings')}
                        ${algsetInfoButton}
                        ${railButton('devtool', 'rail-icon-devtool', 'Devtool')}
                    </div>
                    <div class="rail-extra">
                        ${railButton('import-data', 'rail-icon-import', "Import all app's data")}
                        ${railButton('export-data', 'rail-icon-export', "Export all app's data")}
                    </div>
                </nav>

                <div class="content">
                    <div class="top-bar">
                        <div class="scramble-row">
                            <div class="bar-scramble${scrambleActionClass}" id="scrambleDisplay" data-scramble-action="${scrambleAction}">${currentScramble}</div>
                        </div>
                        <div class="scramble-controls">
                            <button class="bar-btn" id="prevScrambleBtn" ${AppState.previousScramble ? '' : 'disabled'}>← Previous</button>
                            <button class="bar-btn" id="unselprev" ${removeLastDisabled}>${AppState.settings.drillMode ? 'Undo last' : 'Remove last'}</button>
                            <button class="bar-btn" id="nextScrambleBtn">Next →</button>
                            <button class="hint-btn" id="hintBtn" aria-label="Show hint">
                                <svg width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><use href="#icon-lightbulb"/></svg>
                            </button>
                        </div>
                    </div>

                    <div class="timer-zone timer-box ${AppState.selectedCases.length === 0 ? 'disabled' : ''}" id="timerZone">
                        <div class="timer-display" id="timerDisplay">${getInitialTimerDisplay()}</div>
                    </div>

                    <div class="bottom-bar">
                        <div class="bar-scramble previous-scramble" id="previousScrambleDisplay">${previousScramble}</div>
                    </div>
                </div>
            </div>

            <nav class="mobilebar" id="mobilebar">
                ${railButton('cases', 'rail-icon-cases', 'Case selector')}
                ${railButton('drill', 'rail-icon-drill', 'Drill mode', AppState.settings.drillMode)}
                ${railButton('stats', 'rail-icon-stats', 'Case stats')}
                ${railButton('help', 'rail-icon-help', 'Help')}
                ${railButton('settings', 'rail-icon-settings', 'Settings')}
                ${algsetInfoButton}
                ${railButton('devtool', 'rail-icon-devtool', 'Devtool')}
                ${railButton('import-data', 'rail-icon-import', "Import all app's data")}
                ${railButton('export-data', 'rail-icon-export', "Export all app's data")}
            </nav>
        </div>
    `;
    setupEventListeners();
}

// Generate new scramble from selected cases
async function generateNewScramble() {
    if (AppState.selectedCases.length === 0) {
        if (AppState.currentScramble) AppState.scrambleHistory.push(AppState.currentScramble);
        AppState.previousScramble = AppState.scrambleHistory[AppState.scrambleHistory.length - 1] || null;
        AppState.currentScramble = null;
        renderApp();
        return;
    }

    const randomCase = AppState.selectedCases[Math.floor(Math.random() * AppState.selectedCases.length)];
    const pathLabel = formatTrainingPathLabel(randomCase._path, randomCase.caseName);
    
    try {
        const { generateHexState } = (await ensureFeatureModules()).hexState;

        // Config is already in correct format from JSON creator
        const config = applyUserControlOverrides({
            topLayer: randomCase.inputTop,
            bottomLayer: randomCase.inputBottom,
            middleLayer: randomCase.equator || ['/'],
            RUL: randomCase.rul || [0],
            RDL: randomCase.rdl || [0],
            AUF: randomCase.auf || ['U0'],
            ADF: randomCase.adf || ['D0'],
            constraints: randomCase.constraints || {},
            parity: randomCase.parity || ['on']
        });

        const result = generateHexState(config);
        
        // Generate scramble using solver with retry logic
        let scramble = '';
        let attempts = 0;
        const maxAttempts = 10;
        
        while (attempts < maxAttempts) {
            try {
                if (typeof window.Square1Solver !== 'undefined' && typeof window.Square1Solver.solve === 'function') {
                    scramble = window.Square1Solver.solve(result.hexState);
                    break;
                } else {
                    console.error('Square1Solver not available:', typeof window.Square1Solver);
                    scramble = 'Solver not loaded - check console';
                    break;
                }
            } catch (solverError) {
                attempts++;
                if (isRecoverableSolverRandomizationError(solverError)) {
                    if (attempts < maxAttempts) {
                        continue;
                    }
                }
                
                console.error('Solver error after retries:', solverError);
                scramble = 'Solver error: ' + cleanSolverErrorMessage(solverError);
                break;
            }
        }
        
        if (AppState.currentScramble) AppState.scrambleHistory.push(AppState.currentScramble);
        AppState.previousScramble = AppState.scrambleHistory[AppState.scrambleHistory.length - 1] || null;
        AppState.removeLastConsumedKey = '';
        AppState.currentScramble = {
            ...result, 
            caseName: randomCase.caseName, 
            pathLabel,
            _path: randomCase._path,
            _jsonName: randomCase._jsonName,
            alg: randomCase.alg || '',
            scramble: formatScrambleDisplay(scramble)
        };
        renderApp();
    } catch (error) {
        console.error('Error generating scramble:', error);
        if (AppState.currentScramble) AppState.scrambleHistory.push(AppState.currentScramble);
        AppState.previousScramble = AppState.scrambleHistory[AppState.scrambleHistory.length - 1] || null;
        AppState.removeLastConsumedKey = '';
        AppState.currentScramble = {
            hexState: 'Error generating scramble', 
            scramble: 'Error: ' + error.message,
            caseName: randomCase.caseName,
            pathLabel,
            _path: randomCase._path,
            _jsonName: randomCase._jsonName
        };
        renderApp();
    }
}

// Setup event listeners
let globalTimerListenersAttached = false;
let trainerClickListenerAttached = false;

function setupEventListeners() {
    if (!trainerClickListenerAttached) {
        document.getElementById('app')?.addEventListener('click', handleTrainerClick);
        trainerClickListenerAttached = true;
    }

    const timerZone = document.getElementById('timerZone');
    timerZone?.addEventListener('mousedown', handleTimerMouseDown);
    timerZone?.addEventListener('mouseup', handleTimerMouseUp);
    timerZone?.addEventListener('touchstart', handleTimerTouchStart);
    timerZone?.addEventListener('touchend', handleTimerTouchEnd);

    if (!globalTimerListenersAttached) {
        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('keyup', handleKeyUp);
        globalTimerListenersAttached = true;
    }
}

function handleTrainerClick(event) {
    const target = event.target;
    const app = document.getElementById('app');
    if (!app?.contains(target) || !target.closest('.trainer-shell')) return;
    if (target.closest('.modal')) return;

    if (target.closest('#squango-home')) {
        window.location.href = 'https://squan-go.web.app/';
        return;
    }
    if (target.closest('#selectAlgsetBtn')) return openAlgsetSelectorModal();
    if (target.closest('#algsetUserControlsBtn')) return openAlgsetUserControlsModal();
    if (target.closest('#scrambleDisplay')) {
        const action = document.getElementById('scrambleDisplay')?.dataset.scrambleAction;
        if (action === 'select-algset') return openAlgsetSelectorModal();
        if (action === 'restart-drill') return restartDrill();
        if (action === 'select-cases') return openCaseSelectionModal();
        return;
    }
    if (target.closest('#prevScrambleBtn')) {
        if (AppState.scrambleHistory.length > 0) {
            AppState.currentScramble = AppState.scrambleHistory.pop();
            AppState.previousScramble = AppState.scrambleHistory[AppState.scrambleHistory.length - 1] || null;
            renderApp();
        }
        return;
    }
    if (target.closest('#nextScrambleBtn')) return void generateNewScramble();
    if (target.closest('#unselprev')) return AppState.settings.drillMode ? undoDrillSolve() : removeLastSolve();
    if (target.closest('#hintBtn')) return openHintModal();
    if (target.closest('#rail-toggle')) {
        document.getElementById('rail')?.classList.toggle('collapsed');
        return;
    }

    const actionElement = target.closest('[data-action]');
    if (!actionElement?.closest('.rail, .mobilebar')) return;
    handleRailAction(actionElement.dataset.action);
}

function renderUserControlOptions(section, control) {
    const config = getUserControlOptionConfig(section);
    if (!config || !control.enabled) return '';
    const allowed = new Set(control.allowed);
    const selected = new Set(control.selected);
    const options = config.options.filter((option) => allowed.has(option.id));
    const grouped = options.reduce((groups, option) => {
        const group = option.group || '';
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(option);
        return groups;
    }, new Map());
    if (grouped.size) {
        return [...grouped.entries()].map(([group, groupOptions]) => `
            <div class="user-control-section">
                <label class="settings-label">${escapeHtml(group)}</label>
                <div class="user-control-grid" style="--user-control-columns:${config.columns};">
                    ${groupOptions.map((option) => `
                        <label class="user-control-option">
                            <input type="checkbox" value="${escapeHtml(option.id)}" ${selected.has(option.id) ? 'checked' : ''} onchange='setAlgsetUserControlSelection(${JSON.stringify(section)}, ${JSON.stringify(option.id)}, this.checked)'>
                            <span>${escapeHtml(option.label)}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `).join('');
    }
    return `
        <div class="user-control-grid" style="--user-control-columns:${config.columns};">
            ${options.map((option) => `
                <label class="user-control-option">
                    <input type="checkbox" value="${escapeHtml(option.id)}" ${selected.has(option.id) ? 'checked' : ''} onchange='setAlgsetUserControlSelection(${JSON.stringify(section)}, ${JSON.stringify(option.id)}, this.checked)'>
                    <span>${escapeHtml(option.label)}</span>
                </label>
            `).join('')}
        </div>
    `;
}

function openAlgsetUserControlsModal() {
    const metadata = getTrainingAlgsetMetadata();
    if (!hasEnabledUserControls(metadata)) return;
    const sections = Object.entries(metadata.userControls).filter(([, control]) => control.enabled);
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.innerHTML = `
        <div class="modal-content algset-user-controls-modal">
            <div class="modal-header">
                <h2>Training Preferences</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body">
                <p class="user-control-help">Select nothing in a group to keep that part default.</p>
                ${sections.map(([section, control]) => {
                    const config = getUserControlOptionConfig(section);
                    const hasGroups = config.options.some((option) => option.group);
                    return `
                        <div class="settings-group user-control-section">
                            ${hasGroups ? '' : `<label class="settings-label">${escapeHtml(config.label)}</label>`}
                            ${renderUserControlOptions(section, control)}
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal) modal.remove();
    });
}

window.setAlgsetUserControlSelection = function(section, optionId, checked) {
    const metadata = getTrainingAlgsetMetadata();
    const control = metadata.userControls[section];
    if (!control?.enabled) return;
    const allowed = new Set(control.allowed);
    if (!allowed.has(optionId)) return;
    const selected = new Set(control.selected);
    if (checked) selected.add(optionId);
    else selected.delete(optionId);
    control.selected = normalizeUserControlIds(section, [...selected]);
    AppState.trainingJSONMetadata[getTrainingMetadataKey(AppState.activeTrainingJSON)] = metadata;
    saveTrainingMetadata();
    if (AppState.currentScramble) void generateNewScramble();
};

function handleRailAction(action) {
    switch (action) {
        case 'cases':
            if (AppState.activeTrainingJSON) {
                openCaseSelectionModal();
            } else {
                openAlgsetSelectorModal();
            }
            break;
        case 'drill':
            toggleDrillMode();
            break;
        case 'stats':
            openStatsModal();
            break;
        case 'help':
            openHelpModal();
            break;
        case 'settings':
            openSettingsModal();
            break;
        case 'algset-info':
            openAlgsetInfoModal();
            break;
        case 'import-data':
            openImportAllDataModal();
            break;
        case 'export-data':
            exportAllAppData();
            break;
        case 'devtool':
            void window.showJsonCreatorFullscreen();
            break;
    }
}

function downloadJSONFile(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

function exportAllAppData() {
    downloadJSONFile('squanx-app-data.json', {
        version: 1,
        exportedAt: new Date().toISOString(),
        trainingJSONs: AppState.trainingJSONs,
        trainingJSONMetadata: AppState.trainingJSONMetadata,
        activeTrainingJSON: AppState.activeTrainingJSON,
        selectedCasesByAlgset: AppState.selectedCasesByAlgset,
        selectedCases: AppState.selectedCases,
        caseTreeExpandedByAlgset: AppState.caseTreeExpandedByAlgset,
        developingJSONs: AppState.developingJSONs,
        developingJSONMetadata: AppState.developingJSONMetadata,
        activeDevelopingJSON: AppState.activeDevelopingJSON,
        sessionTimes: AppState.sessionTimes,
        settings: AppState.settings
    });
}

function openImportAllDataModal() {
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.innerHTML = `
        <div class="modal-content">
            <div class="modal-header">
                <h2>Import App Data</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body">
                <div class="settings-group">
                    <label class="settings-label">Paste JSON or Drag & Drop File</label>
                    <textarea class="settings-input import-drop-textarea" id="importAllDataInput" placeholder="Paste exported SquanX app data here..."
                        ondragover="event.preventDefault();"
                        ondrop="handleAllDataFileDrop(event)"></textarea>
                </div>
                <div class="button-group">
                    <button class="btn btn-secondary" onclick="this.closest('.modal').remove()">Cancel</button>
                    <button class="btn btn-primary" onclick="importAllAppData()">Import</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal) modal.remove();
    });
}

window.handleAllDataFileDrop = function(event) {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (loadEvent) => {
        document.getElementById('importAllDataInput').value = loadEvent.target.result;
    };
    reader.readAsText(file);
};

window.importAllAppData = async function() {
    const jsonText = document.getElementById('importAllDataInput')?.value.trim();
    if (!jsonText) return showFloatingMessage('Please paste or drop an app data export', 'error');
    try {
        const data = JSON.parse(jsonText);
        AppState.trainingJSONs = data.trainingJSONs || {};
        AppState.trainingJSONMetadata = data.trainingJSONMetadata || {};
        for (const [name, algsetData] of Object.entries(AppState.trainingJSONs)) {
            const metadataKey = getTrainingMetadataKey(name);
            AppState.trainingJSONMetadata[metadataKey] = normalizeAlgsetMetadata({
                ...extractAlgsetMetadata(algsetData),
                ...(AppState.trainingJSONMetadata[metadataKey] || {}),
                ...(AppState.trainingJSONMetadata[name] || {})
            });
            if (metadataKey !== name) delete AppState.trainingJSONMetadata[name];
            AppState.trainingJSONs[name] = expandCompactAlgset(algsetData);
        }
        removeDefaultAlgsetsFromImportedStorage();
        AppState.activeTrainingJSON = getDefaultTrainingAlgset(data.activeTrainingJSON)?.name
            || (data.activeTrainingJSON && AppState.trainingJSONs[data.activeTrainingJSON]
                ? data.activeTrainingJSON
                : getFirstAvailableTrainingAlgsetName());
        AppState.selectedCasesByAlgset = data.selectedCasesByAlgset || {};
        AppState.caseTreeExpandedByAlgset = data.caseTreeExpandedByAlgset || {};
        if (Array.isArray(data.selectedCases) && AppState.activeTrainingJSON && !AppState.selectedCasesByAlgset[AppState.activeTrainingJSON]) {
            AppState.selectedCasesByAlgset[AppState.activeTrainingJSON] = data.selectedCases;
        }
        if (isDefaultTrainingAlgset(AppState.activeTrainingJSON)) await ensureDefaultTrainingAlgset(AppState.activeTrainingJSON);
        if (AppState.activeTrainingJSON) activateTrainingJSON(AppState.activeTrainingJSON, { selectAllWhenMissing: true });
        else AppState.selectedCases = [];
        AppState.developingJSONs = data.developingJSONs || { default: DEFAULT_ALGSET };
        AppState.developingJSONMetadata = data.developingJSONMetadata || {};
        AppState.activeDevelopingJSON = data.activeDevelopingJSON && AppState.developingJSONs[data.activeDevelopingJSON]
            ? data.activeDevelopingJSON
            : Object.keys(AppState.developingJSONs)[0] || 'default';
        AppState.sessionTimes = data.sessionTimes || {};
        AppState.settings = { ...AppState.settings, ...(data.settings || {}) };
        saveTrainingJSONs();
        saveDevelopingJSONs();
        saveSelectedCases();
        saveCaseTreeExpandedState();
        saveSessionTimes();
        saveSettings();
        AppState.currentScramble = null;
        AppState.previousScramble = null;
        AppState.scrambleHistory = [];
        applyTheme();
        document.querySelector('.modal')?.remove();
        renderApp();
        showFloatingMessage('App data imported', 'success');
    } catch (error) {
        showFloatingMessage(`Invalid app data: ${error.message}`, 'error');
    }
};

function removeLastSolve() {
    const targetKey = getScrambleCaseKey(AppState.previousScramble);
    if (!targetKey || AppState.removeLastConsumedKey === targetKey) {
        renderApp();
        return;
    }

    const previousCount = AppState.selectedCases.length;
    const removedCase = AppState.selectedCases.find((item) => getSelectedCaseKey(item) === targetKey);
    AppState.selectedCases = AppState.selectedCases.filter((item) => getSelectedCaseKey(item) !== targetKey);
    AppState.removeLastConsumedKey = targetKey;
    if (AppState.selectedCases.length === previousCount) {
        renderApp();
        return;
    }
    saveSelectedCases();
    if (AppState.selectedCases.length === 0) {
        AppState.timerState = 'idle';
        AppState.currentScramble = null;
    }
    showFloatingMessage(`Deselected ${removedCase?.caseName || AppState.previousScramble?.caseName || 'last case'}`, 'success');
    renderApp();
}

// Timer handlers
let spacePressed = false;
let timerHoldStartTime = 0;
let timerPreparingInterval = null;

function isEditableEventTarget(target) {
    if (!target || target === document || target === window) return false;
    return Boolean(target.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]'))
        || Boolean(target.isContentEditable);
}

function isInteractiveNonTimerTarget(target) {
    if (!target || target === document || target === window) return false;
    if (isEditableEventTarget(target)) return true;
    return Boolean(target.closest?.('button, a, input, textarea, select, [role="button"], [role="menuitem"]'));
}

function isTimerKeyboardContext(event) {
    if (isEditableEventTarget(event.target) || isEditableEventTarget(document.activeElement)) return false;
    if (document.querySelector('.modal.active') || document.getElementById('jsonCreatorFullscreen')) return false;

    const timerZone = document.getElementById('timerZone');
    if (!timerZone || timerZone.classList.contains('disabled')) return false;
    if (isInteractiveNonTimerTarget(event.target) || isInteractiveNonTimerTarget(document.activeElement)) return false;

    return true;
}

function handleTimerMouseDown() {
    if (AppState.selectedCases.length === 0) return;
    if (AppState.timerState === 'running') return;
    if (AppState.timerState === 'idle') {
        AppState.timerState = 'preparing';
        timerHoldStartTime = Date.now();
        updateTimerDisplay();
        
        const requiredDuration = AppState.settings.startingCueDuration * 1000;
        if (requiredDuration > 0) {
            timerPreparingInterval = setInterval(() => {
                if (AppState.timerState !== 'preparing') {
                    clearInterval(timerPreparingInterval);
                    return;
                }
                const holdDuration = Date.now() - timerHoldStartTime;
                if (holdDuration >= requiredDuration) {
                    updateTimerDisplay();
                    clearInterval(timerPreparingInterval);
                }
            }, 50);
        }
    }
}

function handleTimerMouseUp() {
    const display = document.getElementById('timerDisplay');
    if (!display) return;
    
    if (AppState.timerState === 'running') {
        stopTimer();
    } else if (AppState.timerState === 'preparing') {
        const holdDuration = Date.now() - timerHoldStartTime;
        const requiredDuration = AppState.settings.startingCueDuration * 1000;
        clearInterval(timerPreparingInterval);
        AppState.timerState = 'idle';
        display.className = 'timer-display';
        
        if (holdDuration >= requiredDuration) {
            startTimer();
        } else {
            updateTimerDisplay();
        }
    }
}

function handleTimerTouchStart(e) {
    e.preventDefault();
    handleTimerMouseDown(e);
}

function handleTimerTouchEnd(e) {
    e.preventDefault();
    handleTimerMouseUp();
}

function handleKeyDown(e) {
    if (!isTimerKeyboardContext(e)) return;
    if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        if (AppState.selectedCases.length === 0) return;
        if (!spacePressed) {
            spacePressed = true;
            if (AppState.timerState === 'idle') {
                AppState.timerState = 'preparing';
                timerHoldStartTime = Date.now();
                updateTimerDisplay();
                
                const requiredDuration = AppState.settings.startingCueDuration * 1000;
                if (requiredDuration > 0) {
                    timerPreparingInterval = setInterval(() => {
                        if (AppState.timerState !== 'preparing') {
                            clearInterval(timerPreparingInterval);
                            return;
                        }
                        const holdDuration = Date.now() - timerHoldStartTime;
                        if (holdDuration >= requiredDuration) {
                            updateTimerDisplay();
                            clearInterval(timerPreparingInterval);
                        }
                    }, 50);
                }
            }
        }
    } else if (e.code === 'Escape') {
        if (AppState.timerState === 'running') {
            e.preventDefault();
            AppState.timerState = 'idle';
            updateTimerDisplay();
        }
    }
}

function handleKeyUp(e) {
    if (isEditableEventTarget(e.target) || isEditableEventTarget(document.activeElement)) return;
    if (!isTimerKeyboardContext(e) && !spacePressed) return;
    if (e.code === 'Space') {
        e.preventDefault();
        if (spacePressed) {
            spacePressed = false;
            const display = document.getElementById('timerDisplay');
            
            if (AppState.timerState === 'running') {
                stopTimer();
            } else if (AppState.timerState === 'preparing') {
                const holdDuration = Date.now() - timerHoldStartTime;
                const requiredDuration = AppState.settings.startingCueDuration * 1000;
                clearInterval(timerPreparingInterval);
                AppState.timerState = 'idle';
                display.className = 'timer-display';
                
                if (holdDuration >= requiredDuration) {
                    startTimer();
                } else {
                    updateTimerDisplay();
                }
            }
        }
    }
}

function startTimer() {
    stackmatDriven = false; // the Stackmat handler sets it again right after if it started this solve
    AppState.timerState = 'running';
    AppState.timerStart = Date.now();
    AppState.timerElapsed = 0;
    const display = document.getElementById('timerDisplay');
    if (display) {
        display.className = 'timer-display';
    }
    requestAnimationFrame(updateTimer);
}

function stopTimer(elapsedOverrideMs) {
    stackmatDriven = false;
    AppState.timerState = 'idle';
    AppState.timerElapsed = Number.isFinite(elapsedOverrideMs)
        ? elapsedOverrideMs
        : Date.now() - AppState.timerStart;
    clearInterval(AppState.timerInterval);
    const display = document.getElementById('timerDisplay');
    if (display) {
        display.className = 'timer-display';
        const seconds = (AppState.timerElapsed / 1000).toFixed(2);
        display.textContent = seconds;
    }

    // Save time to session
    if (AppState.activeTrainingJSON && AppState.currentScramble) {
        if (!AppState.sessionTimes[AppState.activeTrainingJSON]) {
            AppState.sessionTimes[AppState.activeTrainingJSON] = [];
        }
        const timeInSeconds = AppState.timerElapsed / 1000;
        const slashes = countScrambleSlashes(AppState.currentScramble.scramble);
        AppState.sessionTimes[AppState.activeTrainingJSON].push({
            caseName: AppState.currentScramble.caseName,
            path: AppState.currentScramble._path || '',
            time: timeInSeconds,
            ...(slashes === null ? {} : { slashes })
        });
        saveSessionTimes();
        if (AppState.settings.drillMode) completeDrillCase();
    }
    void generateNewScramble();
}

function updateTimer() {
    if (AppState.timerState === 'running') {
        AppState.timerElapsed = Date.now() - AppState.timerStart;
        const display = document.getElementById('timerDisplay');
        if (display) {
            const seconds = (AppState.timerElapsed / 1000).toFixed(2);
            display.textContent = seconds;
        }
        requestAnimationFrame(updateTimer);
    }
}

function updateTimerDisplay() {
    const display = document.getElementById('timerDisplay');
    if (!display) return;

    if (AppState.timerState === 'preparing') {
        const holdDuration = Date.now() - timerHoldStartTime;
        const requiredDuration = AppState.settings.startingCueDuration * 1000;
        
        display.className = 'timer-display';
        display.textContent = '0.00';
        if (holdDuration >= requiredDuration) {
            display.classList.add('ready');
        } else {
            display.classList.add('preparing');
        }
    } else if (AppState.timerState === 'running') {
        display.className = 'timer-display';
        const seconds = (AppState.timerElapsed / 1000).toFixed(2);
        display.textContent = seconds;
    } else if (AppState.timerState === 'idle') {

        display.className = 'timer-display';
        if (AppState.selectedCases.length === 0) {
            display.textContent = '--:--';
            return;
        }
        // Show last time from session
        if (AppState.activeTrainingJSON && AppState.sessionTimes[AppState.activeTrainingJSON]) {
            const times = AppState.sessionTimes[AppState.activeTrainingJSON];
            if (times.length > 0) {
                const lastTime = times[times.length - 1].time;
                display.textContent = lastTime.toFixed(2);
            } else {
                display.textContent = '0.00';
            }
        } else {
            display.textContent = '0.00';
        }
    }
}

// Case selection modal
// Case selection modal
// Algset selector modal
function openAlgsetSelectorModal() {
    const modal = document.createElement('div');
    modal.className = 'modal active';

    modal.innerHTML = `
        <div class="modal-content">
            <div class="modal-header">
                <h2>Select Algset</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body">
                <div id="algsetContent"></div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    renderAlgsetSelectorContent();

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
        }
    });
}

window.switchAlgsetTab = function(tab) {
    const allTabs = document.querySelectorAll('.algset-tab');
    allTabs.forEach(t => {
        if (t.id === `tab-${tab}`) {
            t.classList.add('active');
        } else {
            t.classList.remove('active');
        }
    });
    renderAlgsetSelectorContent();
};

function renderAlgsetSelectorContent() {
    const content = document.getElementById('algsetContent');
    if (!content) return;

    const importedAlgsets = getImportedTrainingAlgsetNames();
    const defaultGroups = getDefaultAlgsetGroups();

    const importedMarkup = importedAlgsets.length ? `
        <section class="algset-section">
            <h3>My algsets</h3>
            <div class="algset-list">
                ${importedAlgsets.map(name => `
                    <div class="algset-item ${name === AppState.activeTrainingJSON ? 'active' : ''}" onclick='selectImportedAlgset(${JSON.stringify(name)})' oncontextmenu='openAlgsetContextMenu(event, ${JSON.stringify(name)}, "imported")'>
                        <span>${escapeHtml(name)}</span>
                    </div>
                `).join('')}
            </div>
        </section>
    ` : '';

    content.innerHTML = `
        <section class="algset-section">
            <h3>Default</h3>
            ${defaultGroups.map((group) => `
                <div class="algset-subsection">
                    <h4>${escapeHtml(group.name)}</h4>
                    <div class="algset-list">
                        ${group.items.map(algset => `
                            <div class="algset-item ${algset.name === AppState.activeTrainingJSON ? 'active' : ''}" onclick='selectDefaultAlgset(${JSON.stringify(algset.name)})' oncontextmenu='openAlgsetContextMenu(event, ${JSON.stringify(algset.name)}, "default")'>
                                <span>${escapeHtml(algset.label)} <small>by ${escapeHtml(algset.author)}</small></span>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `).join('')}
        </section>
        ${importedMarkup}
        <div class="algset-import-footer">
            <button class="btn btn-primary" onclick="openImportAlgsetModal()">Add new algset</button>
        </div>
    `;
}

window.selectDefaultAlgset = async function(name) {
    try {
        await ensureDefaultTrainingAlgset(name);
    } catch (error) {
        console.error(`Could not load default algset ${name}:`, error);
        showFloatingMessage(`Couldn't grab ${name} right now.`, 'info');
        return;
    }
    activateTrainingJSON(name, { selectAllWhenMissing: true });
    document.querySelector('.modal')?.remove();
    renderApp();
    void generateNewScramble();
};

function closeAlgsetContextMenu() {
    document.querySelector('.algset-context-menu')?.remove();
}

function getAlgsetContextItems(name, type) {
    const items = [
        { action: 'select', label: 'Select' }
    ];
    if (type !== 'default') {
        const names = getImportedTrainingAlgsetNames();
        const index = names.indexOf(name);
        items.push(
            { action: 'delete', label: 'Delete' },
            { action: 'move-up', label: 'Move up', disabled: index <= 0 },
            { action: 'move-down', label: 'Move down', disabled: index < 0 || index >= names.length - 1 }
        );
    }
    items.push({ action: 'open-devtool', label: 'Open in devtool' });
    return items;
}

window.openAlgsetContextMenu = function(event, name, type) {
    event.preventDefault();
    event.stopPropagation();
    closeAlgsetContextMenu();

    const menu = document.createElement('div');
    menu.className = 'algset-context-menu';
    menu.innerHTML = getAlgsetContextItems(name, type).map((item) => `
        <button class="algset-context-item ${item.disabled ? 'disabled' : ''}" type="button" data-action="${item.action}" ${item.disabled ? 'disabled' : ''}>
            ${escapeHtml(item.label)}
        </button>
    `).join('');
    document.body.appendChild(menu);

    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - rect.height - 8))}px`;

    menu.addEventListener('click', (clickEvent) => {
        const item = clickEvent.target.closest('.algset-context-item');
        if (!item || item.disabled) return;
        closeAlgsetContextMenu();
        void handleAlgsetContextAction(item.dataset.action, name, type);
    });

    setTimeout(() => {
        document.addEventListener('click', closeAlgsetContextMenu, { once: true });
        document.addEventListener('contextmenu', closeAlgsetContextMenu, { once: true });
    }, 0);
};

async function getAlgsetDataForAction(name, type) {
    if (type === 'default') return ensureDefaultTrainingAlgset(name);
    return getTrainingJSONData(name);
}

async function handleAlgsetContextAction(action, name, type) {
    if (action === 'select') {
        if (type === 'default') await window.selectDefaultAlgset(name);
        else window.selectImportedAlgset(name);
        return;
    }

    if (type !== 'default' && action === 'delete') {
        window.removeAlgset(name);
        return;
    }

    if (type !== 'default' && action === 'move-up') {
        moveImportedAlgset(name, -1);
        return;
    }

    if (type !== 'default' && action === 'move-down') {
        moveImportedAlgset(name, 1);
        return;
    }

    if (action === 'open-devtool') {
        await openAlgsetInDevtool(name, type);
    }
}

function moveImportedAlgset(name, direction) {
    const importedNames = getImportedTrainingAlgsetNames();
    const orderedNames = Object.keys(AppState.trainingJSONs);
    const importedIndex = importedNames.indexOf(name);
    const importedTargetName = importedNames[importedIndex + direction];
    if (!importedTargetName) return;
    const entries = Object.entries(AppState.trainingJSONs);
    const index = entries.findIndex(([entryName]) => entryName === name);
    const nextIndex = orderedNames.indexOf(importedTargetName);
    if (index < 0 || nextIndex < 0) return;
    [entries[index], entries[nextIndex]] = [entries[nextIndex], entries[index]];
    AppState.trainingJSONs = Object.fromEntries(entries);
    saveTrainingJSONs();
    renderAlgsetSelectorContent();
}

function getUniqueRootName(baseName) {
    const fallback = String(baseName || 'default').trim() || 'default';
    if (!AppState.developingJSONs[fallback]) return fallback;
    let counter = 1;
    let name = `${fallback} ${counter}`;
    while (AppState.developingJSONs[name]) {
        counter += 1;
        name = `${fallback} ${counter}`;
    }
    return name;
}

async function openAlgsetInDevtool(name, type) {
    let data;
    try {
        data = await getAlgsetDataForAction(name, type);
    } catch (error) {
        console.error(`Could not load algset ${name} for devtool:`, error);
        showFloatingMessage(`Couldn't grab ${name} right now.`, 'info');
        return;
    }
    if (!data) return;

    const rootName = getUniqueRootName(name);
    AppState.developingJSONs[rootName] = cloneJSON(data);
    AppState.developingJSONMetadata[rootName] = normalizeAlgsetMetadata(
        type === 'default' ? AppState.trainingJSONMetadata[getTrainingMetadataKey(name)] : getTrainingAlgsetMetadata(name)
    );
    AppState.activeDevelopingJSON = rootName;
    saveDevelopingJSONs();
    document.querySelectorAll('.modal').forEach((modal) => modal.remove());
    await openDevtoolFullscreen();
}

window.selectImportedAlgset = function(name) {
    activateTrainingJSON(name, { selectAllWhenMissing: true });
    document.querySelector('.modal')?.remove();
    renderApp();
    void generateNewScramble();
};

window.removeAlgset = function(name) {
    if (isDefaultTrainingAlgset(name)) return;
    showConfirmationModal(
        'Remove Algset',
        `Remove algset "${name}"?`,
        async () => {
            delete AppState.trainingJSONs[name];
            delete AppState.trainingJSONMetadata[getTrainingMetadataKey(name)];
            delete AppState.trainingJSONMetadata[name];
            delete AppState.selectedCasesByAlgset[name];
            if (AppState.activeTrainingJSON === name) {
                AppState.activeTrainingJSON = getFirstAvailableTrainingAlgsetName();
                if (isDefaultTrainingAlgset(AppState.activeTrainingJSON)) await ensureDefaultTrainingAlgset(AppState.activeTrainingJSON);
                if (AppState.activeTrainingJSON) activateTrainingJSON(AppState.activeTrainingJSON, { selectAllWhenMissing: true });
                else AppState.selectedCases = [];
            }
            saveTrainingJSONs();
            saveSelectedCases();
            renderAlgsetSelectorContent();
            renderApp();
        }
    );
};

window.openImportAlgsetModal = function() {
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.style.zIndex = '10001';
    modal.innerHTML = `
        <div class="modal-content">
            <div class="modal-header">
                <h2>Import Algset</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body">
                <div class="settings-group">
                    <label class="settings-label">Algset Name</label>
                    <input type="text" id="importAlgsetName" class="settings-input" placeholder="Enter algset name">
                </div>
                <div class="settings-group">
                    <label class="settings-label">Paste JSON or Drag & Drop File</label>
                    <textarea class="settings-input import-drop-textarea" id="importAlgsetInput" placeholder="Paste your JSON here..."
                        ondragover="event.preventDefault();"
                        ondrop="handleAlgsetFileDrop(event)"
                        style="min-height: 300px; font-family: 'Courier New', monospace;"></textarea>
                </div>
                <div class="button-group">
                    <button class="btn btn-secondary" onclick="this.closest('.modal').remove()">Cancel</button>
                    <button class="btn btn-primary" onclick="importAlgset()">Import</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
        }
    });
};

window.handleAlgsetFileDrop = function(event) {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file && file.type === 'application/json') {
        const reader = new FileReader();
        reader.onload = function(e) {
            document.getElementById('importAlgsetInput').value = e.target.result;
            if (!document.getElementById('importAlgsetName').value) {
                document.getElementById('importAlgsetName').value = file.name.replace('.json', '');
            }
        };
        reader.readAsText(file);
    }
};

window.importAlgset = function() {
    const name = document.getElementById('importAlgsetName').value.trim();
    const jsonText = document.getElementById('importAlgsetInput').value.trim();

    if (!name) {
        showFloatingMessage('Please enter an algset name', 'error');
        return;
    }

    if (!jsonText) {
        showFloatingMessage('Please paste or drop a JSON file', 'error');
        return;
    }

    try {
        const parsed = JSON.parse(jsonText);
        importTrainingJSONData(name, parsed, { activate: true, selectAll: true });

        showFloatingMessage('Algset imported successfully!', 'success');
        setTimeout(() => {
            const modals = document.querySelectorAll('.modal');
            modals.forEach(m => m.remove());
            renderApp();
            void generateNewScramble();
        }, 500);
    } catch (error) {
        showFloatingMessage('Invalid JSON: ' + error.message, 'error');
    }
};

// Case selection modal
function openCaseSelectionModal() {
    if (!AppState.activeTrainingJSON || !getTrainingJSONData(AppState.activeTrainingJSON)) {
        showFloatingMessage('Please select an algset first', 'error');
        return;
    }

    const modal = document.createElement('div');
    modal.className = 'modal active';

    modal.innerHTML = `
        <div class="modal-content case-selection-content">
            <div class="modal-header">
                <h2>Select Cases - ${escapeHtml(getAlgsetDisplayLabel(AppState.activeTrainingJSON))}</h2>
                <label class="case-icon-control">
                    <span>Icon</span>
                    <select class="settings-input case-icon-select" onchange="changeCaseIconMode(this.value)">
                        <option value="none" ${getCaseIconMode(AppState.activeTrainingJSON) === 'none' ? 'selected' : ''}>None</option>
                        <option value="top" ${getCaseIconMode(AppState.activeTrainingJSON) === 'top' ? 'selected' : ''}>Top</option>
                        <option value="bottom" ${getCaseIconMode(AppState.activeTrainingJSON) === 'bottom' ? 'selected' : ''}>Bottom</option>
                        <option value="both" ${getCaseIconMode(AppState.activeTrainingJSON) === 'both' ? 'selected' : ''}>Both</option>
                    </select>
                </label>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body">
                <div class="tree-view" id="caseTree"></div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    renderCaseTree();
    void ensureCaseIconRenderer().then(() => renderCaseTree());
    const resizeCaseModal = () => updateCaseSelectionModalHeight();
    window.addEventListener('resize', resizeCaseModal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            window.removeEventListener('resize', resizeCaseModal);
            modal.remove();
        }
    });
    modal.querySelector('.close-btn')?.addEventListener('click', () => window.removeEventListener('resize', resizeCaseModal), { once: true });
}

window.switchTrainingTab = function (name) {
    activateTrainingJSON(name, { selectAllWhenMissing: true });

    // Update tab styles
    const allTabs = document.querySelectorAll('#trainingTabs button');
    allTabs.forEach(tab => {
        if (tab.id === `tab-${name}`) {
            tab.classList.add('primary');
        } else {
            tab.classList.remove('primary');
        }
    });

    renderCaseTree();
};

// Render case tree
function renderCaseTree() {
    const treeContainer = document.getElementById('caseTree');
    if (!treeContainer) return;

    const activeData = getTrainingJSONData(AppState.activeTrainingJSON) || {};
    if (!AppState.caseTreeExpandedByAlgset[AppState.activeTrainingJSON]) {
        AppState.caseTreeExpandedByAlgset[AppState.activeTrainingJSON] = getFolderPaths(activeData);
        saveCaseTreeExpandedState();
    }
    treeStatsIndex = buildCaseStatsIndex();
    treeContainer.innerHTML = renderTreeNode(activeData, [], 0);
    treeStatsIndex = null;
    updateCaseSelectionModalHeight();
}

function getFolderPaths(node, path = []) {
    const paths = [];
    for (const [key, value] of Object.entries(node || {})) {
        if (value?.caseName !== undefined) continue;
        const nextPath = [...path, key];
        paths.push(nextPath.join('.'));
        paths.push(...getFolderPaths(value, nextPath));
    }
    return paths;
}

function getCasePaths(node, path = []) {
    const paths = [];
    for (const [key, value] of Object.entries(node || {})) {
        const nextPath = [...path, key];
        if (value?.caseName !== undefined) paths.push(nextPath.join('.'));
        else paths.push(...getCasePaths(value, nextPath));
    }
    return paths;
}

function getLongestCaseName(node) {
    return getCasePaths(node).reduce((longest, path) => {
        const parts = path.split('.');
        let current = node;
        for (const part of parts) current = current?.[part];
        const name = String(current?.caseName || parts.at(-1) || '');
        return Math.max(longest, name.length);
    }, 0);
}

function getCaseGridColumns(node, depth) {
    const longest = getLongestCaseName(node);
    const available = Math.max(260, window.innerWidth * 0.78 - depth * 24);
    const estimate = longest * 9 + 72;
    return Math.max(1, Math.min(4, Math.floor(available / Math.max(estimate, 170))));
}

function isPathSelected(path) {
    return AppState.selectedCases.some(c => c._path === path);
}

function getCaseIconMode(algsetName = AppState.activeTrainingJSON) {
    const mode = AppState.caseIconModesByAlgset[algsetName];
    return getValidCaseIconMode(mode);
}

function getCaseIconHex(item) {
    const top = String(item?.inputTop || '').trim();
    const bottom = String(item?.inputBottom || '').trim();
    if (top.length !== 12 || bottom.length !== 12) return '';
    return `${top}|${bottom}`;
}

function renderCaseIcon(item) {
    const mode = getCaseIconMode();
    if (mode === 'none' || typeof caseIconRenderer !== 'function') return '';
    const hex = getCaseIconHex(item);
    if (!hex) return '';
    try {
        const icon = caseIconRenderer(hex, 68, { hideDivider: true }, -28);
        return `<span class="case-icon case-icon-${mode}" aria-hidden="true">${icon}</span>`;
    } catch (error) {
        console.warn('Could not render case icon:', error);
        return '';
    }
}

function escapeAttribute(value) {
    return escapeHtml(value);
}

function getTrainingNodeByPath(tree, path) {
    let current = tree;
    for (const part of String(path || '').split('.').filter(Boolean)) current = current?.[part];
    return current || null;
}

function updateSelectedCaseCountDisplay() {
    const count = document.getElementById('caseCount');
    if (count) count.textContent = getCaseCountLabel();
}

function findTreeNodeByPath(type, path) {
    const attr = type === 'folder' ? 'folderPath' : 'casePath';
    return [...document.querySelectorAll(`[data-${type}-path]`)].find((node) => node.dataset[attr] === path) || null;
}

function updateVisibleFolderCheckboxes() {
    const activeData = getTrainingJSONData(AppState.activeTrainingJSON);
    if (!activeData) return;

    document.querySelectorAll('[data-folder-path]').forEach((folderNode) => {
        const path = folderNode.dataset.folderPath;
        const folderData = getTrainingNodeByPath(activeData, path);
        const checkbox = folderNode.firstElementChild?.querySelector('.tree-checkbox');
        if (!folderData || !checkbox) return;
        const casePaths = getCasePaths(folderData, path.split('.').filter(Boolean));
        checkbox.checked = casePaths.length > 0 && casePaths.every(isPathSelected);
        checkbox.indeterminate = false;
    });
}

let selectionRefreshTimer = null;

function isCurrentScrambleSelected() {
    const key = getScrambleCaseKey(AppState.currentScramble);
    return Boolean(key) && AppState.selectedCases.some((item) => getSelectedCaseKey(item) === key);
}

function scheduleSelectionRefresh() {
    clearTimeout(selectionRefreshTimer);
    selectionRefreshTimer = setTimeout(() => {
        selectionRefreshTimer = null;
        if (AppState.selectedCases.length === 0) {
            AppState.currentScramble = null;
            AppState.timerState = 'idle';
            renderApp();
            return;
        }
        if (!AppState.currentScramble || !isCurrentScrambleSelected()) {
            void generateNewScramble();
        }
    }, 180);
}

function renderTreeNode(node, path, depth = 0, options = {}) {
    let html = '';

    for (const [key, value] of Object.entries(node)) {
        const currentPath = [...path, key];
        const pathString = currentPath.join('.');
        const isCase = value.caseName !== undefined;
        const pathArg = JSON.stringify(pathString);

        if (isCase) {
            const isSelected = isPathSelected(pathString);
            const caseIcon = renderCaseIcon(value);
            html += `
                        <div class="tree-node tree-node-case" data-case-path="${escapeAttribute(pathString)}" style="--tree-depth:${depth};">
                            <div class="tree-node-header tree-case-card">
                                <div class="tree-case-title">
                                    <input type="checkbox" class="tree-checkbox" 
                                        ${isSelected ? 'checked' : ''} 
                                        onchange='toggleCaseSelection(${pathArg}, this.checked)'
                                    >
                                    ${renderCaseLightDot(pathString, value.caseName)}
                                    <span class="tree-label">${escapeHtml(value.caseName || key)}</span>
                                    ${renderCaseStatsButton(pathString, value.caseName)}
                                </div>
                                ${caseIcon ? `<div class="case-icon-row">${caseIcon}</div>` : ''}
                            </div>
                        </div>
                    `;
        } else {
            const casePaths = getCasePaths(value, currentPath);
            const allSelected = casePaths.length > 0 && casePaths.every(isPathSelected);
            const childColumns = getCaseGridColumns(value, depth + 1);
            const expandedPaths = AppState.caseTreeExpandedByAlgset[AppState.activeTrainingJSON] || [];
            const isExpanded = options.forceExpanded || expandedPaths.includes(pathString);
            const folderWeight = Math.max(600, Math.round(900 - (1 - (1 / (depth + 1))) * 380));
            html += `
                        <div class="tree-node tree-node-folder" data-folder-path="${escapeAttribute(pathString)}" style="--tree-depth:${depth};">
                            <div class="tree-node-header" onclick='toggleTreeNode(${pathArg})'>
                                <input type="checkbox" class="tree-checkbox" 
                                    ${allSelected ? 'checked' : ''} 
                                    onclick="event.stopPropagation()"
                                    onchange='toggleFolderSelection(${pathArg}, this.checked)'
                                >
                                <span class="tree-label tree-label-folder" style="--folder-weight:${folderWeight};">${key}</span>
                                <button class="tree-toggle" type="button" tabindex="-1">${isExpanded ? '▾' : '▸'}</button>
                            </div>
                            <div class="tree-children ${isExpanded ? 'expanded' : ''}" style="--case-columns:${childColumns};">
                                ${renderTreeNode(value, currentPath, depth + 1, options)}
                            </div>
                        </div>
                    `;
        }
    }

    return html;
}

function updateCaseSelectionModalHeight() {
    const modalContent = document.querySelector('.case-selection-content');
    const treeContainer = document.getElementById('caseTree');
    if (!modalContent || !treeContainer) return;
    if (window.matchMedia('(max-width: 600px)').matches) {
        modalContent.style.height = '';
        return;
    }

    const activeData = getTrainingJSONData(AppState.activeTrainingJSON) || {};
    const body = modalContent.querySelector('.modal-body');
    const header = modalContent.querySelector('.modal-header');
    if (!body || !header) return;

    const measure = document.createElement('div');
    measure.className = 'tree-view case-tree-measure';
    measure.style.width = `${treeContainer.clientWidth}px`;
    measure.innerHTML = renderTreeNode(activeData, [], 0, { forceExpanded: true });
    document.body.appendChild(measure);

    const bodyStyle = getComputedStyle(body);
    const bodyBlockPadding = parseFloat(bodyStyle.paddingTop) + parseFloat(bodyStyle.paddingBottom);
    const expandedHeight = measure.scrollHeight;
    measure.remove();

    const targetHeight = Math.min(
        Math.ceil(header.offsetHeight + bodyBlockPadding + expandedHeight),
        window.innerHeight - 28
    );
    modalContent.style.height = `${targetHeight}px`;
}

window.toggleTreeNode = function (path) {
    const name = AppState.activeTrainingJSON;
    if (!name) return;
    const expanded = new Set(AppState.caseTreeExpandedByAlgset[name] || []);
    if (expanded.has(path)) expanded.delete(path);
    else expanded.add(path);
    AppState.caseTreeExpandedByAlgset[name] = [...expanded];
    saveCaseTreeExpandedState();
    renderCaseTree();
};

window.toggleCaseSelection = function (path, checked) {
    const activeData = getTrainingJSONData(AppState.activeTrainingJSON);
    if (!activeData) return;
    const current = getTrainingNodeByPath(activeData, path);
    if (!current?.caseName) return;

    if (checked) {
        if (!AppState.selectedCases.some(c => c._path === path)) {
            AppState.selectedCases.push({ ...current, _path: path, _jsonName: AppState.activeTrainingJSON });
        }
    } else {
        AppState.selectedCases = AppState.selectedCases.filter(c => c._path !== path);
    }
    scheduleSelectedCasesSave();
    updateSelectedCaseCountDisplay();
    updateVisibleFolderCheckboxes();
    scheduleSelectionRefresh();
};

window.toggleFolderSelection = function (path, checked) {
    const pathParts = path.split('.').filter(Boolean);
    const activeData = getTrainingJSONData(AppState.activeTrainingJSON);
    if (!activeData) return;
    const current = getTrainingNodeByPath(activeData, path);
    if (!current) return;

    const paths = getCasePaths(current, pathParts);
    if (checked) {
        const selectedPaths = new Set(AppState.selectedCases.map(c => c._path));
        for (const casePath of paths) {
            if (!selectedPaths.has(casePath)) {
                const caseNode = getTrainingNodeByPath(activeData, casePath);
                if (!caseNode?.caseName) continue;
                AppState.selectedCases.push({ ...caseNode, _path: casePath, _jsonName: AppState.activeTrainingJSON });
                selectedPaths.add(casePath);
            }
        }
    } else {
        const pathSet = new Set(paths);
        AppState.selectedCases = AppState.selectedCases.filter(c => !pathSet.has(c._path));
    }

    const folderNode = findTreeNodeByPath('folder', path);
    folderNode?.querySelectorAll('.tree-node-case .tree-checkbox').forEach((checkbox) => {
        checkbox.checked = checked;
    });
    scheduleSelectedCasesSave();
    updateSelectedCaseCountDisplay();
    updateVisibleFolderCheckboxes();
    scheduleSelectionRefresh();
};

window.changeCaseIconMode = function(mode) {
    const normalizedMode = getValidCaseIconMode(mode);
    if (AppState.activeTrainingJSON) {
        AppState.caseIconModesByAlgset[AppState.activeTrainingJSON] = normalizedMode;
        saveCaseIconModes();
    }
    AppState.settings.caseIconMode = normalizedMode;
    saveSettings();
    if (normalizedMode !== 'none' && !caseIconRenderer) {
        void ensureCaseIconRenderer().then(() => renderCaseTree());
        return;
    }
    renderCaseTree();
};

function openAlgsetInfoModal() {
    const algset = getDefaultTrainingAlgset(AppState.activeTrainingJSON);
    if (!algset || !hasAlgsetInfo(algset.name)) return;

    const info = algset.info || {};
    const links = Array.isArray(info.links) ? info.links : [];
    const linkMarkup = links.length ? `
        <ul class="algset-info-links">
            ${links.map((link) => `
                <li>
                    <a href="${escapeHtml(link.url || '#')}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label || link.url || 'Resource')}</a>
                </li>
            `).join('')}
        </ul>
    ` : '';

    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.innerHTML = `
        <div class="modal-content help-popup-inner">
            <div class="modal-header">
                <h2>${escapeHtml(getAlgsetDisplayLabel(algset.name))}</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body help-content algset-info-content">
                <section class="help-section">
                    <h3>${escapeHtml(algset.label)}</h3>
                    <p>${escapeHtml(info.text || '')}</p>
                    ${linkMarkup}
                </section>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (event) => {
        if (event.target === modal) modal.remove();
    });
}

// Settings modal
function openSettingsModal(section = '') {
    document.getElementById('settingsModal')?.remove();
    const settings = AppState.settings;
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.id = 'settingsModal';
    modal.innerHTML = `
        <div class="modal-content settings-popup-inner settings-modal">
            <div class="modal-header settings-header">
                <h2>Settings</h2>
                <button class="close-btn" aria-label="Close settings" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body settings-body">
                <section class="settings-card" id="settings-general">
                    <div class="settings-card-heading"><h3>Appearance &amp; timing</h3></div>
                    <div class="settings-row">
                        <span>Theme</span>
                        <button class="theme-switch" type="button" role="switch" aria-label="Dark theme" aria-checked="${settings.theme === 'dark'}" onclick="cycleTheme()">
                            <svg class="theme-sun" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>
                            <svg class="theme-moon" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 13.1A8.7 8.7 0 0 1 10.9 3.5a8.7 8.7 0 1 0 9.6 9.6Z"/></svg>
                        </button>
                    </div>
                    <label class="settings-row">
                        <span>Starting cue<small>Hold before starting the timer to prevent accidental starts.</small></span>
                        <span class="settings-unit-input settings-cue-input">
                            <input type="number" class="settings-input cue-input" id="cueDurationInput" aria-label="Starting cue in seconds" min="0.0" max="0.5" step="0.05" value="${settings.startingCueDuration}" onchange="changeCueDuration(this.value)">
                            <span aria-hidden="true">s</span>
                        </span>
                    </label>
                </section>
                <section class="settings-card" id="settings-timer">
                    <div class="settings-card-heading"><h3>Timer connection</h3></div>
                    <div class="settings-row">
                        <span>Stackmat<small>Record solves from a timer connected by audio.</small></span>
                        <button class="settings-cycle-btn" type="button" id="stackmatToggleBtn" onclick="toggleStackmat()">${settings.stackmatEnabled ? 'on' : 'off'}</button>
                    </div>
                    <label class="settings-row">
                        <span>Audio input</span>
                        <select class="settings-input" id="stackmatDeviceSelect" onchange="changeStackmatDevice(this.value)"><option value="">Default input</option></select>
                    </label>
                    <div class="settings-row settings-connection-status"><span>Connection status</span><span id="stackmatStatus">${escapeHtml(stackmatStatusText)}</span></div>
                </section>
                <section class="settings-card" id="settings-stats">
                    <div class="settings-card-heading"><h3>Stat settings</h3></div>
                    <label class="settings-row settings-stats-toggle">
                        <span>Color coding<small id="statsLightHint">${escapeHtml(getStatsLightHint())}</small></span>
                        <input type="checkbox" role="switch" ${settings.statsLights ? 'checked' : ''} onchange="setStatsLights(this.checked)">
                    </label>
                    <label class="settings-row">
                        <span>Color by<small>What decides green, yellow and red.</small></span>
                        <select class="settings-input" id="statsLightModeSelect" onchange="setStatsLightMode(this.value)">
                            <option value="sd" ${getStatsLightMode() === 'sd' ? 'selected' : ''}>Consistency (σ)</option>
                            <option value="time" ${getStatsLightMode() === 'time' ? 'selected' : ''}>Average time</option>
                        </select>
                    </label>
                    <label class="settings-row" id="statsWindowRow" ${getStatsLightMode() === 'time' ? '' : 'hidden'}>
                        <span>Average over<small>Latest solves of each case (0 = all).</small></span>
                        <span class="settings-unit-input settings-unit-wide"><input type="number" class="stats-num" id="lightWindowInput" aria-label="Solves used for the average (0 = all)" min="0" step="1" value="${getStatsTimeWindow()}" onchange="setStatsTimeWindow(this.value)"><span aria-hidden="true">solves</span></span>
                    </label>
                    <fieldset class="settings-stats-limits" id="statsLightLimits" ${settings.statsLights ? '' : 'disabled'}>
                        ${renderStatsLimitsMarkup()}
                    </fieldset>
                </section>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    void populateStackmatDevices();
    requestAnimationFrame(() => window.scrollToSettingsSection(section || 'general'));
    modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.remove();
    });
}

window.scrollToSettingsSection = function(section) {
    const modal = document.getElementById('settingsModal');
    const body = modal?.querySelector('.settings-body');
    const target = modal?.querySelector(`#settings-${section}`);
    if (!body || !target) return;
    body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - 20;

};

function openAboutModal() {
    openHelpModal();
}

function openHelpModal() {
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.innerHTML = `
        <div class="modal-content help-popup-inner">
            <div class="modal-header">
                <h2>Help</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body help-content">
                <section class="help-section">
                    <h3>Trainer</h3>
                    <p>The trainer is for selecting an algset, choosing cases, generating scrambles, timing solves, and reviewing hints. Use the algset selector in the top bar to choose EOCP or one of your own algsets. The first time an algset opens, every case is selected; after that, SquanX remembers your selected cases per algset.</p>
                    <p>Open Case selector from the rail to choose cases. Folder checkboxes select or deselect everything inside that folder, individual case checkboxes autosave immediately, and expanded folders are remembered.</p>
                    <p>Use Add new algset from the algset selector to import a JSON file by paste or drag-and-drop. Imported algsets appear under My algsets.</p>
                </section>
                <section class="help-section">
                    <h3>Devtool</h3>
                    <p>The devtool is the algset creator. Open it from the rail to create roots, folders, cases, templates, scripts, bulk imports, and JSON exports.</p>
                    <p>A root is one complete algset workspace. Use the Root dropdown above the tree to switch roots. Right-click roots, folders, or cases for the full action menu: rename, run, copy, paste, export JSON, move, reset, delete, and script actions where they apply.</p>
                    <p>The devtool has its own Help menu with the detailed shortcut and workflow reference. For scripted algset creation, see the <a href="${COMMAND_REFERENCE_URL}" target="_blank" rel="noopener noreferrer">Algset Script command reference</a>.</p>
                </section>
                <section class="help-section">
                    <h3>Backups</h3>
                    <p>Use the import/export buttons at the bottom of the rail to move all app data at once, including trainer algsets, selected cases, devtool roots, templates, settings, and session times.</p>
                </section>
                <section class="help-section">
                    <h3>Where Things Go</h3>
                    <p>Train in the devtool sends the current root straight to the trainer. Extract JSON shows the compact export for the current root. Download saves that export as a file. Copy copies the export text.</p>
                </section>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
        }
    });
}

window.changeTheme = function(theme) {
    AppState.settings.theme = theme;
    saveSettings();
    applyTheme();
    const toggle = document.querySelector('#settingsModal .theme-switch');
    toggle?.setAttribute('aria-checked', String(theme === 'dark'));
};

window.cycleTheme = function() {
    window.changeTheme(AppState.settings.theme === 'dark' ? 'light' : 'dark');
};

window.changeCueDuration = function(value) {
    const numValue = parseFloat(value);
    if (!isNaN(numValue) && numValue >= 0.0 && numValue <= 0.5) {
        AppState.settings.startingCueDuration = numValue;
        saveSettings();
    }
};


// ---------------------------------------------------------------------------
// Drill mode: every selected case is solved once. After each solve the case is
// removed from the selection so it does not come back, until all are done.
// Leaving drill mode puts the cases back.
// ---------------------------------------------------------------------------
function getCaseCountLabel() {
    return AppState.settings.drillMode
        ? `Drill - ${AppState.selectedCases.length} left`
        : `${AppState.selectedCases.length} selected`;
}

function saveDrillPools() {
    writeLocalJSON('sq1DrillPools', AppState.drillPoolByAlgset);
}

function snapshotDrillPool() {
    const name = AppState.activeTrainingJSON;
    if (!name) return;
    AppState.drillPoolByAlgset[name] = AppState.selectedCases
        .map((item) => ({ _path: item._path }))
        .filter((item) => item._path);
    saveDrillPools();
}

// Put the cases of the drill back into the selection (the remaining ones stay).
function restoreDrillPool(name = AppState.activeTrainingJSON, keepPool = false) {
    const pool = AppState.drillPoolByAlgset[name];
    if (!Array.isArray(pool)) return;
    const tree = getTrainingJSONData(name);
    if (tree) {
        const have = new Set(AppState.selectedCases.map(getSelectedCaseKey));
        const restored = [];
        pool.forEach((entry) => {
            const current = getTrainingCaseByPath(tree, entry._path);
            if (!current) return;
            const item = { ...current, _path: entry._path, _jsonName: name };
            if (!have.has(getSelectedCaseKey(item))) restored.push(item);
        });
        AppState.selectedCases = [...AppState.selectedCases, ...restored];
    }
    if (!keepPool) delete AppState.drillPoolByAlgset[name];
    saveDrillPools();
}

// Runs whenever an algset becomes active, so the selection always matches the mode.
function reconcileDrillForActiveAlgset() {
    const name = AppState.activeTrainingJSON;
    if (!name) return;
    AppState.drillTimes = [];
    AppState.drillLast = null;
    AppState.drillComplete = false;
    const hasPool = Array.isArray(AppState.drillPoolByAlgset[name]);
    if (AppState.settings.drillMode) {
        if (!hasPool) snapshotDrillPool();
        else if (AppState.selectedCases.length === 0) AppState.drillComplete = true;
    } else if (hasPool) {
        restoreDrillPool(name);
    }
}

function toggleDrillMode() {
    if (AppState.timerState === 'running') {
        showFloatingMessage('Finish the current solve first', 'error');
        return AppState.settings.drillMode;
    }
    const enable = !AppState.settings.drillMode;
    AppState.settings.drillMode = enable;
    saveSettings();
    AppState.drillTimes = [];
    AppState.drillLast = null;
    AppState.drillComplete = false;
    AppState.drillSummary = '';
    if (enable) {
        snapshotDrillPool();
    } else {
        restoreDrillPool();
        saveSelectedCases();
    }
    if (AppState.selectedCases.length > 0) void generateNewScramble();
    else renderApp();
    return enable;
}

// Called right after a solve is saved: the solved case leaves the selection.
function completeDrillCase() {
    const solved = AppState.currentScramble;
    const key = getScrambleCaseKey(solved);
    if (!key) return;
    const solvedCase = AppState.selectedCases.find((item) => getSelectedCaseKey(item) === key);
    if (!solvedCase) return;

    const name = AppState.activeTrainingJSON;
    const pool = AppState.drillPoolByAlgset[name];
    if (Array.isArray(pool) && !pool.some((entry) => entry._path === solvedCase._path)) {
        pool.push({ _path: solvedCase._path });
        saveDrillPools();
    }

    AppState.selectedCases = AppState.selectedCases.filter((item) => getSelectedCaseKey(item) !== key);
    AppState.drillLast = solvedCase;
    AppState.drillTimes.push(AppState.timerElapsed / 1000);
    saveSelectedCases();

    if (AppState.selectedCases.length === 0) {
        AppState.drillComplete = true;
        const total = AppState.drillTimes.length;
        const average = AppState.drillTimes.reduce((sum, t) => sum + t, 0) / total;
        AppState.drillSummary = `${total} cases · avg ${average.toFixed(2)}s`;
    }
}

// Put the last solved case back in the drill and drop that time from the session.
function undoDrillSolve() {
    const last = AppState.drillLast;
    if (!last) {
        renderApp();
        return;
    }
    const name = AppState.activeTrainingJSON;
    const times = AppState.sessionTimes[name];
    if (Array.isArray(times) && times.length > 0 && times[times.length - 1].caseName === last.caseName) {
        times.pop();
        saveSessionTimes();
    }
    AppState.selectedCases = [...AppState.selectedCases, last];
    AppState.drillTimes.pop();
    AppState.drillLast = null;
    AppState.drillComplete = false;
    AppState.drillSummary = '';
    saveSelectedCases();
    void generateNewScramble();
}

// Start the same drill again with every case of the original selection.
function restartDrill() {
    restoreDrillPool(AppState.activeTrainingJSON, true);
    AppState.drillTimes = [];
    AppState.drillLast = null;
    AppState.drillComplete = false;
    AppState.drillSummary = '';
    saveSelectedCases();
    if (AppState.selectedCases.length > 0) void generateNewScramble();
    else renderApp();
}

// Stackmat support

let stackmat = null;
let stackmatStatusText = 'Off';
let stackmatPrepActive = false;
let stackmatLastSignalUi = 0;

function setStackmatStatus(text) {
    stackmatStatusText = text;
    const el = document.getElementById('stackmatStatus');
    if (el) el.textContent = text;
}

function stackmatSetPrep(kind) {
    // kind: 'preparing' | 'ready' | null
    const display = document.getElementById('timerDisplay');
    if (!display) return;
    if (kind === null) {
        if (stackmatPrepActive && AppState.timerState === 'preparing') {
            AppState.timerState = 'idle';
            updateTimerDisplay();
        }
        stackmatPrepActive = false;
        return;
    }
    if (AppState.timerState === 'running') return;
    stackmatPrepActive = true;
    AppState.timerState = 'preparing';
    display.className = `timer-display ${kind}`;
    display.textContent = '0.00';
}

let stackmatLastTime = -1;
let stackmatLastChangeAt = 0;
let stackmatFrozenTime = -1; // time of the solve we just stopped (ignore repeats of it)
let stackmatLastStatus = '';
let stackmatDriven = false; // current solve was started by the Stackmat
const STACKMAT_FROZEN_MS = 250; // a running clock that does not advance this long has stopped
const STACKMAT_MIN_SOLVE_MS = 300; // shorter runs ended by "idle" count as false starts
const STACKMAT_MAX_START_MS = 1500; // a real start begins near 0; anything else is a decode glitch
const STACKMAT_MAX_JUMP_MS = 1000; // bigger jumps between packets are glitches

function finishStackmatSolve(timeMs, reason = 'status') {
    // The Stackmat display truncates to hundredths, it never rounds.
    const truncated = Math.floor(Math.max(timeMs, 0) / 10) * 10;
    console.debug('[stackmat] stop', reason, timeMs, '->', truncated);
    stackmatDriven = false;
    stackmatPrepActive = false;
    stackmatFrozenTime = timeMs;
    stopTimer(truncated);
}

function cancelStackmatSolve(reason) {
    // Reset or false start (decode glitch): drop the run without recording a solve.
    console.debug('[stackmat] cancel', reason);
    stackmatDriven = false;
    stackmatPrepActive = false;
    AppState.timerState = 'idle';
    updateTimerDisplay();
}

// A solve driven by the Stackmat only ends when the Stackmat itself confirms it
// (a stop packet, or hands on the pads, or repeated packets with a frozen time).
// If the cable drops and packets just stop arriving, the timer keeps running and
// resyncs with the Stackmat clock as soon as packets come back.
function handleStackmatPacket(p) {
    if (p.status !== stackmatLastStatus) {
        console.debug('[stackmat] status', JSON.stringify(stackmatLastStatus), '->', JSON.stringify(p.status), 'time', p.timeMs);
        stackmatLastStatus = p.status;
    }
    setStackmatStatus(`Connected (${p.status === ' ' ? 'running' : p.status})`);
    if (AppState.selectedCases.length === 0) return;
    const now = performance.now();

    if (AppState.timerState === 'running') {
        if (!stackmatDriven) return; // solve started with keyboard/mouse

        // The Stackmat shows 0.00 after a reset, so a packet that is not "running" and carries
        // no time means the run was cleared: cancel it and leave everything as it was. Only a
        // packet that still carries the stopped time ends the solve and gets saved.
        if (p.reset) {
            if (p.timeMs >= STACKMAT_MIN_SOLVE_MS) {
                // Some models report "idle" right after the stop, with the final time.
                finishStackmatSolve(p.timeMs, 'idle after run');
            } else {
                cancelStackmatSolve('reset while running');
            }
            return;
        }
        if (!p.running) {
            // S, or hands on the pads (A/C/L/R).
            if (p.timeMs > 0) finishStackmatSolve(p.timeMs, 'status');
            else cancelStackmatSolve('cleared while running');
            return;
        }
        // Running packet: drop obvious decode glitches (time going backwards or jumping).
        if (p.timeMs < stackmatLastTime || p.timeMs - stackmatLastTime > STACKMAT_MAX_JUMP_MS) {
            console.debug('[stackmat] ignored glitch', stackmatLastTime, '->', p.timeMs);
            return;
        }
        if (p.timeMs !== stackmatLastTime) {
            stackmatLastTime = p.timeMs;
            stackmatLastChangeAt = now;
            // Keep the local animation in sync with the Stackmat clock.
            AppState.timerStart = Date.now() - p.timeMs;
        } else if (now - stackmatLastChangeAt > STACKMAT_FROZEN_MS) {
            // Some models keep sending the "running" status with a frozen time.
            finishStackmatSolve(p.timeMs, 'frozen');
        }
        return;
    }

    if (p.running) {
        // Ignore repeats of the solve we just stopped, and starts that do not begin near 0.
        if (p.timeMs === stackmatFrozenTime) return;
        if (p.timeMs > STACKMAT_MAX_START_MS) return;
        stackmatFrozenTime = -1;
        stackmatPrepActive = false;
        startTimer();
        stackmatLastTime = p.timeMs;
        stackmatLastChangeAt = now;
        stackmatDriven = true;
        AppState.timerStart = Date.now() - p.timeMs;
        return;
    }

    if (p.reset) {
        stackmatFrozenTime = -1;
        stackmatSetPrep(null);
        return;
    }
    if (p.stopped) return;

    // L / R = one hand, C = both hands (not ready yet), A = ready to start.
    if (p.status === 'A') stackmatSetPrep('ready');
    else if (p.status === 'L' || p.status === 'R' || p.status === 'C') stackmatSetPrep('preparing');
}

async function startStackmat() {
    if (stackmat) return true;
    try {
        const { Stackmat } = await import('./stackmat.js');
        const sm = new Stackmat({
            onPacket: handleStackmatPacket,
            onSignal: (peak) => {
                const now = performance.now();
                if (now - stackmatLastSignalUi < 500) return;
                stackmatLastSignalUi = now;
                if (peak < 0.01) setStackmatStatus('Listening… no signal (check gain / jack)');
                else if (stackmatStatusText.startsWith('Listening')) setStackmatStatus('Signal detected, waiting for data…');
            }
        });
        await sm.start(AppState.settings.stackmatDeviceId || undefined);
        stackmat = sm;
        if (sm.deviceFallback) {
            // The saved input no longer exists (device ids change); use the default one.
            AppState.settings.stackmatDeviceId = '';
            saveSettings();
            const select = document.getElementById('stackmatDeviceSelect');
            if (select) select.value = '';
            showFloatingMessage('Saved Stackmat input not found, using the default input', 'info');
        }
        setStackmatStatus('Listening…');
        // Browsers may keep audio suspended until the first user gesture.
        const resume = () => stackmat?.resume();
        document.addEventListener('pointerdown', resume, { once: true });
        document.addEventListener('keydown', resume, { once: true });
        return true;
    } catch (error) {
        console.error('Stackmat start failed', error);
        AppState.settings.stackmatEnabled = false;
        saveSettings();
        setStackmatStatus('Error: ' + (error?.message || 'could not open audio input'));
        const btn = document.getElementById('stackmatToggleBtn');
        if (btn) btn.textContent = 'off';
        showFloatingMessage('Stackmat: could not open the audio input', 'error');
        return false;
    }
}

function stopStackmat() {
    stackmatDriven = false;
    stackmat?.stop();
    stackmat = null;
    stackmatSetPrep(null);
    setStackmatStatus('Off');
}

async function populateStackmatDevices() {
    const select = document.getElementById('stackmatDeviceSelect');
    if (!select || !navigator.mediaDevices?.enumerateDevices) return;
    try {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        select.innerHTML = '<option value="">Default input</option>' + devices
            .map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Input ${i + 1}`)}</option>`)
            .join('');
        select.value = AppState.settings.stackmatDeviceId || '';
    } catch (error) {
        console.error('Could not list audio inputs', error);
    }
}

window.toggleStackmat = async function() {
    const btn = document.getElementById('stackmatToggleBtn');
    if (AppState.settings.stackmatEnabled) {
        AppState.settings.stackmatEnabled = false;
        saveSettings();
        stopStackmat();
        if (btn) btn.textContent = 'off';
        return;
    }
    AppState.settings.stackmatEnabled = true;
    saveSettings();
    if (btn) btn.textContent = 'on';
    if (await startStackmat()) void populateStackmatDevices();
};

window.changeStackmatDevice = async function(deviceId) {
    AppState.settings.stackmatDeviceId = deviceId;
    saveSettings();
    if (stackmat) {
        stopStackmat();
        await startStackmat();
    }
};

// ---------------------------------------------------------------------------
// Case stats: average and consistency per case.
// Color coding has two modes (Settings > Stat settings > Color by):
//  - consistency (default): standard deviation of the last STATS_RECENT solves of the case
//    (green <= lightGreenSd, red > lightRedSd, yellow in between). A slow case is not
//    flagged just for being slow, only for being inconsistent.
//  - average time: green when the average of the case is <= lightGreenTime, red when it is
//    > lightRedTime, yellow in between.
// Solves are also tagged with the bar state of their scramble: an odd number of "/"
// leaves the bar flipped, an even number leaves it solved.
// Click a case to see its image and every saved time (each one can be deleted).
// ---------------------------------------------------------------------------
let treeStatsIndex = null; // set while the case selector renders, so each case can show its light
let statsDetailKey = null; // case open in the stats detail view (null = list)
let statsDetailBar = 'all'; // all | solved | flipped | unknown: times shown in the detail view

const STATS_RECENT = 20; // solves used to measure consistency
const STATS_MIN_RECENT = 5; // fewer solves than this: no color coding yet
const BAR_MODES = ['all', 'solved', 'flipped', 'split'];
const BAR_LABELS = { all: 'All', solved: 'Bar solved', flipped: 'Bar flipped', unknown: 'Unknown' };
const BAR_TIPS = {
    all: 'Every solve of the case, whatever the bar state',
    solved: 'Scrambles with an even number of / (bar solved)',
    flipped: 'Scrambles with an odd number of / (bar flipped)',
    unknown: 'Solves saved before the bar state was recorded'
};

// Number of "/" in a scramble, or null when there is no real scramble (errors, empty).
function countScrambleSlashes(text) {
    const value = String(text || '').trim();
    if (!value || /^(solver|error)/i.test(value)) return null;
    return (value.match(/\//g) || []).length;
}

function getEntryBar(entry) {
    if (!Number.isInteger(entry?.slashes)) return 'unknown';
    return entry.slashes % 2 === 0 ? 'solved' : 'flipped';
}

function normalizeBarMode(value) {
    if (value === 'odd') return 'flipped';
    if (value === 'even') return 'solved';
    return BAR_MODES.includes(value) ? value : 'all';
}

// Count, average, best, worst and consistency (sample std-dev of the last STATS_RECENT solves).
function summarizeEntries(entries) {
    const times = entries.map((entry) => entry.time);
    const count = times.length;
    const recent = times.slice(-STATS_RECENT);
    const recentMean = recent.length ? recent.reduce((total, t) => total + t, 0) / recent.length : 0;
    const sd = recent.length > 1
        ? Math.sqrt(recent.reduce((total, t) => total + (t - recentMean) ** 2, 0) / (recent.length - 1))
        : 0;
    return {
        entries,
        count,
        avg: count ? times.reduce((total, t) => total + t, 0) / count : 0,
        best: count ? Math.min(...times) : 0,
        worst: count ? Math.max(...times) : 0,
        sd,
        recentCount: recent.length
    };
}

// Groups the saved times of an algset by case. Old times without a path are matched
// by case name when that name is unique in the algset. mode: all | solved | flipped
// (one stat per case) or split (one stat per case and bar state). Each stat keeps the
// position of its times in the saved list (entries) so single times can be deleted.
function buildCaseStatsIndex(name = AppState.activeTrainingJSON, mode = 'all') {
    const result = new Map();
    const tree = getTrainingJSONData(name);
    const times = AppState.sessionTimes[name];
    if (!tree || !Array.isArray(times)) return result;

    const nameToPath = new Map();
    getCasePaths(tree).forEach((path) => {
        const caseName = getTrainingNodeByPath(tree, path)?.caseName;
        if (caseName === undefined) return;
        nameToPath.set(caseName, nameToPath.has(caseName) ? null : path);
    });

    const cases = new Map();
    times.forEach((entry, index) => {
        const time = Number(entry?.time);
        if (!Number.isFinite(time)) return;
        const path = entry.path && getTrainingNodeByPath(tree, entry.path)
            ? entry.path
            : nameToPath.get(entry.caseName) || '';
        const key = path || `name:${entry.caseName}`;
        let item = cases.get(key);
        if (!item) {
            item = { key, path, caseName: entry.caseName, entries: [] };
            cases.set(key, item);
        }
        item.entries.push({ index, time, bar: getEntryBar(entry) });
    });

    const add = (key, item, entries, bar = '') => {
        if (entries.length === 0) return;
        result.set(key, { key, baseKey: item.key, path: item.path, caseName: item.caseName, bar, entries, ...summarizeEntries(entries) });
    };
    cases.forEach((item) => {
        if (mode === 'all') add(item.key, item, item.entries);
        else if (mode === 'split') ['solved', 'flipped'].forEach((bar) => add(`${item.key}|${bar}`, item, item.entries.filter((e) => e.bar === bar), bar));
        else add(item.key, item, item.entries.filter((e) => e.bar === mode));
    });
    return result;
}

function getStatsLightMode() {
    return AppState.settings.statsLightMode === 'time' ? 'time' : 'sd';
}

// Settings keys of the limits used by the current color-coding mode.
function getStatsLimitKeys(mode = getStatsLightMode()) {
    return mode === 'time'
        ? { green: 'lightGreenTime', red: 'lightRedTime' }
        : { green: 'lightGreenSd', red: 'lightRedSd' };
}

function getStatsLightHint() {
    if (getStatsLightMode() !== 'time') return `Highlight case consistency using the last ${STATS_RECENT} solves.`;
    const windowSize = getStatsTimeWindow();
    return windowSize > 0
        ? `Highlight each case by the average of its last ${windowSize} solves.`
        : 'Highlight each case by its average time (all solves).';
}

// Legend + rows of the green / yellow / red limits for the current mode.
function renderStatsLimitsMarkup() {
    const keys = getStatsLimitKeys();
    const green = AppState.settings[keys.green];
    const red = AppState.settings[keys.red];
    const legend = getStatsLightMode() === 'time' ? 'Average time, in seconds' : 'Standard deviation (σ), in seconds';
    return `
        <legend>${legend}</legend>
        <div class="settings-color-scale">
            <label class="settings-color-row">
                <span class="settings-color-name"><span class="case-light case-light-green" aria-hidden="true"></span>Green</span>
                <span class="settings-color-rule">Up to</span>
                <span class="settings-unit-input"><input type="number" class="stats-num" id="lightGreenInput" aria-label="Green threshold in seconds" min="0" step="0.05" value="${green}" onchange="setStatsLimit('green', this.value)"><span aria-hidden="true">s</span></span>
            </label>
            <div class="settings-color-row">
                <span class="settings-color-name"><span class="case-light case-light-yellow" aria-hidden="true"></span>Yellow</span>
                <span class="settings-color-rule">Between</span>
                <span class="settings-color-range" id="statsYellowRange">${green}–${red} s</span>
            </div>
            <label class="settings-color-row">
                <span class="settings-color-name"><span class="case-light case-light-red" aria-hidden="true"></span>Red</span>
                <span class="settings-color-rule">Above</span>
                <span class="settings-unit-input"><input type="number" class="stats-num" id="lightRedInput" aria-label="Red threshold in seconds" min="0" step="0.05" value="${red}" onchange="setStatsLimit('red', this.value)"><span aria-hidden="true">s</span></span>
            </label>
        </div>
    `;
}

// How many of the latest solves the average-time mode uses (0 = all of them).
function getStatsTimeWindow() {
    const n = Math.floor(Number(AppState.settings.lightTimeWindow));
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// Average shown for a case and used by the 'time' color mode: the latest solves only when
// a window is set in that mode, otherwise all of them.
function getStatsAverage(entries) {
    const windowSize = getStatsLightMode() === 'time' ? getStatsTimeWindow() : 0;
    const list = windowSize > 0 ? entries.slice(-windowSize) : entries;
    return list.length ? list.reduce((total, entry) => total + entry.time, 0) / list.length : 0;
}

// Color of a case. 'sd' mode: consistency (σ of the last solves, needs STATS_MIN_RECENT).
// 'time' mode: average time of the case (green below a time, red above another).
function getStatsLight(stat) {
    if (!AppState.settings.statsLights) return '';
    const keys = getStatsLimitKeys();
    const green = AppState.settings[keys.green];
    const red = AppState.settings[keys.red];
    let value;
    if (getStatsLightMode() === 'time') {
        if (stat.count < 1) return '';
        value = getStatsAverage(stat.entries);
    } else {
        if (stat.recentCount < STATS_MIN_RECENT) return '';
        value = stat.sd;
    }
    if (value <= green) return 'green';
    if (value > red) return 'red';
    return 'yellow';
}

// CSS class that colors the number the light is based on (σ or average).
function getStatsValueClass(light, column) {
    const colored = (column === 'avg') === (getStatsLightMode() === 'time');
    return light && colored ? ` stats-sd-${light}` : '';
}

function renderCaseLightDot(pathString, caseName) {
    if (!treeStatsIndex) return '';
    const stat = treeStatsIndex.get(pathString) || treeStatsIndex.get(`name:${caseName}`);
    const light = stat ? getStatsLight(stat) : '';
    if (!light) return '';
    const title = `σ ${stat.sd.toFixed(2)}s (last ${stat.recentCount}) · ${getStatsAverage(stat.entries).toFixed(2)}s average · ${stat.count} solves`;
    return `<span class="case-light case-light-${light}" title="${escapeAttribute(title)}"></span>`;
}

// Small button next to a case in the selector that opens its times (only if it has any).
function renderCaseStatsButton(pathString, caseName) {
    if (!treeStatsIndex) return '';
    const stat = treeStatsIndex.get(pathString) || treeStatsIndex.get(`name:${caseName}`);
    if (!stat) return '';
    const title = `${stat.count} solve${stat.count === 1 ? '' : 's'} · ${getStatsAverage(stat.entries).toFixed(2)}s average. Click to see and delete times`;
    return `<button type="button" class="tree-case-stats" data-stats-key="${escapeAttribute(stat.key)}" title="${escapeAttribute(title)}" aria-label="Show times" onclick="event.stopPropagation(); openCaseStats(this.dataset.statsKey)">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="6" y1="19" x2="6" y2="11"/><line x1="12" y1="19" x2="12" y2="5"/><line x1="18" y1="19" x2="18" y2="14"/><line x1="3" y1="20" x2="21" y2="20"/></svg>
    </button>`;
}

function getCaseStatsLabel(stat, tree) {
    if (!stat.path) return stat.caseName || 'Unknown case';
    const parts = stat.path.split('.').filter(Boolean);
    const caseName = getTrainingNodeByPath(tree, stat.path)?.caseName || parts.at(-1);
    return [...parts.slice(0, -1), caseName].join(' > ');
}

// Keep the timer shown on the main screen in sync after times were deleted.
function refreshTimerAfterTimesChange() {
    if (AppState.timerState !== 'idle') return;
    const display = document.getElementById('timerDisplay');
    if (display) display.textContent = getInitialTimerDisplay();
}

function renderStatsList() {
    const list = document.getElementById('statsList');
    const summary = document.getElementById('statsSummary');
    if (!list || !summary) return;

    const name = AppState.activeTrainingJSON;
    const tree = getTrainingJSONData(name);
    const mode = normalizeBarMode(AppState.settings.statsBar);
    const rows = [...buildCaseStatsIndex(name, mode).values()];
    const labelOf = (stat) => getCaseStatsLabel(stat, tree);

    const sorters = {
        slowest: (a, b) => getStatsAverage(b.entries) - getStatsAverage(a.entries),
        fastest: (a, b) => getStatsAverage(a.entries) - getStatsAverage(b.entries),
        consistency: (a, b) => b.sd - a.sd,
        solves: (a, b) => b.count - a.count,
        name: (a, b) => labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true })
    };
    rows.sort(sorters[AppState.settings.statsSort] || sorters.slowest);

    if (!name || rows.length === 0) {
        summary.hidden = true;
        summary.textContent = '';
        list.innerHTML = `<div class="stats-empty">${mode === 'all'
            ? 'No times yet for this algset. Solve a few cases and they will show up here.'
            : 'No times for this filter yet.'}</div>`;
        return;
    }

    const totalCases = tree ? getCasePaths(tree).length : rows.length;
    const totalSolves = rows.reduce((sum, stat) => sum + stat.count, 0);
    const overall = rows.reduce((sum, stat) => sum + stat.avg * stat.count, 0) / totalSolves;
    const withoutBar = mode === 'all'
        ? 0
        : [...buildCaseStatsIndex(name, 'all').values()].reduce((sum, stat) => sum + stat.entries.filter((e) => e.bar === 'unknown').length, 0);
    const caseCount = new Set(rows.map((stat) => stat.baseKey)).size;
    summary.hidden = false;
    summary.innerHTML = `
        <dl class="stats-overview">
            <div><dt>Cases trained</dt><dd>${caseCount}<small> / ${totalCases}</small></dd></div>
            <div><dt>Solves</dt><dd>${totalSolves}</dd></div>
            <div><dt>Average</dt><dd>${overall.toFixed(2)}<small> s</small></dd></div>
        </dl>
        ${withoutBar > 0 ? `<p class="stats-summary-note">${withoutBar} older solve${withoutBar === 1 ? '' : 's'} without bar info not counted</p>` : ''}
    `;

    list.innerHTML = `
        <div class="stats-row stats-head">
            <span>Case</span><span>Solves</span><span${getStatsLightMode() === 'time' && getStatsTimeWindow() > 0 ? ` title="Average of the latest ${getStatsTimeWindow()} solves"` : ''}>Avg</span><span class="stats-sigma" title="Standard deviation of the last ${STATS_RECENT} solves">σ</span><span>Best</span>
        </div>
        ${rows.map((stat) => {
            const light = getStatsLight(stat);
            const tag = stat.bar ? `<span class="stats-tag">${BAR_LABELS[stat.bar]}</span>` : '';
            return `
            <div class="stats-row stats-row-click" data-key="${escapeAttribute(stat.key)}" onclick="openStatsCase(this.dataset.key)" title="Show times">
                <span class="stats-case"><span class="case-light case-light-${light || 'none'}"></span><span class="stats-case-name">${escapeHtml(labelOf(stat))}</span>${tag}</span>
                <span>${stat.count}</span>
                <span class="stats-avg${getStatsValueClass(light, 'avg')}">${getStatsAverage(stat.entries).toFixed(2)}</span>
                <span class="stats-sd${getStatsValueClass(light, 'sd')}">${stat.count > 1 ? stat.sd.toFixed(2) : '—'}</span>
                <span>${stat.best.toFixed(2)}</span>
            </div>`;
        }).join('')}
    `;
}

async function fillStatsCaseImage(stat, tree) {
    const missing = '<span class="stats-no-image">No image for this case</span>';
    const el = document.getElementById('statsCaseImage');
    if (!el) return;
    const item = stat.path ? getTrainingCaseByPath(tree, stat.path) : null;
    const hex = item ? getCaseIconHex(item) : '';
    if (!hex) {
        el.innerHTML = missing;
        return;
    }
    const renderer = await ensureCaseIconRenderer();
    const target = document.getElementById('statsCaseImage');
    if (!target || statsDetailKey !== stat.key) return; // the view changed while loading
    try {
        target.innerHTML = renderer
            ? `<span class="case-icon case-icon-both" aria-hidden="true">${renderer(hex, 68, { hideDivider: true }, -28)}</span>`
            : missing;
    } catch (error) {
        console.warn('Could not render case image:', error);
        target.innerHTML = missing;
    }
}

function getBarGroups(stat) {
    const groups = { all: stat.entries, solved: [], flipped: [], unknown: [] };
    stat.entries.forEach((entry) => groups[entry.bar].push(entry));
    return groups;
}

function renderStatsDetail(body, title) {
    const name = AppState.activeTrainingJSON;
    const tree = getTrainingJSONData(name);
    const stat = buildCaseStatsIndex(name, 'all').get(statsDetailKey);
    if (!stat) {
        // Every time of this case was deleted: back to the list.
        statsDetailKey = null;
        renderStatsView();
        return;
    }
    title.textContent = getCaseStatsLabel(stat, tree);

    const groups = getBarGroups(stat);
    const keys = ['all', 'solved', 'flipped', ...(groups.unknown.length > 0 ? ['unknown'] : [])];
    if (!keys.includes(statsDetailBar)) statsDetailBar = 'all';
    const chosen = groups[statsDetailBar];
    const summary = summarizeEntries(chosen);
    const light = chosen.length ? getStatsLight(summary) : '';

    const chips = keys.map((key) => {
        const group = summarizeEntries(groups[key]);
        return `<button class="stats-chip${key === statsDetailBar ? ' active' : ''}" type="button" title="${escapeAttribute(BAR_TIPS[key])}" onclick="setStatsDetailBar('${key}')">
            ${BAR_LABELS[key]}<small>${group.count ? `${group.count} · ${group.avg.toFixed(2)}s` : '—'}</small>
        </button>`;
    }).join('');

    const rows = [...chosen].reverse().map((entry, i) => {
        const tag = statsDetailBar === 'all' && entry.bar !== 'unknown'
            ? `<span class="stats-tag">${BAR_LABELS[entry.bar]}</span>`
            : '';
        return `
            <div class="stats-time-row">
                <span class="stats-time-n">#${chosen.length - i}</span>
                <span class="stats-time-mid"><span class="stats-time-value">${entry.time.toFixed(2)}s</span>${tag}</span>
                <button class="stats-time-del" type="button" title="Delete this time" aria-label="Delete this time" onclick="deleteCaseTime(${entry.index})">×</button>
            </div>`;
    }).join('');

    const deleteLabels = {
        all: 'Delete all times of this case',
        solved: 'Delete the bar solved times',
        flipped: 'Delete the bar flipped times',
        unknown: 'Delete the unknown times'
    };
    const kpi = (label, value, extra = '', tip = '') => `<div${tip ? ` title="${escapeAttribute(tip)}"` : ''}><span${label === 'σ' ? ' class="stats-sigma"' : ''}>${label}</span><strong${extra}>${value}</strong></div>`;
    const has = chosen.length > 0;

    body.innerHTML = `
        <div class="stats-detail-head">
            <button class="stats-link-btn stats-back-btn" type="button" onclick="closeStatsCase()"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 5-7 7 7 7M5 12h14"/></svg><span>Back</span></button>
            <span class="stats-detail-caption">Case overview</span>
        </div>
        <div class="stats-case-image" id="statsCaseImage"></div>
        <div class="stats-chips">${chips}</div>
        <div class="stats-kpis">
            ${kpi('Solves', summary.count)}
            ${kpi('Average', has ? getStatsAverage(chosen).toFixed(2) : '—', getStatsValueClass(light, 'avg') ? ` class="${getStatsValueClass(light, 'avg').trim()}"` : '', getStatsLightMode() === 'time' && getStatsTimeWindow() > 0 ? `Average of the latest ${getStatsTimeWindow()} solves` : '')}
            ${kpi('σ', has && summary.count > 1 ? summary.sd.toFixed(2) : '—', getStatsValueClass(light, 'sd') ? ` class="${getStatsValueClass(light, 'sd').trim()}"` : '', `Standard deviation of the last ${STATS_RECENT} solves`)}
            ${kpi('Best', has ? summary.best.toFixed(2) : '—')}
            ${kpi('Worst', has ? summary.worst.toFixed(2) : '—')}
        </div>
        <div class="stats-times-heading"><h3>Recorded times</h3><span>${chosen.length} solve${chosen.length === 1 ? '' : 's'} · newest first</span></div>
        <div class="stats-times">${rows || '<div class="stats-empty">No times in this group.</div>'}</div>
        <div class="stats-footer">
            <button class="stats-danger-btn" type="button" onclick="deleteCaseTimes()" ${has ? '' : 'disabled'}>${deleteLabels[statsDetailBar]}</button>
        </div>
    `;
    void fillStatsCaseImage(stat, tree);
}

function renderStatsView() {
    const body = document.getElementById('statsBody');
    const title = document.getElementById('statsTitle');
    if (!body || !title) return;
    body.classList.toggle('stats-detail-body', Boolean(statsDetailKey));
    if (statsDetailKey) {
        renderStatsDetail(body, title);
        return;
    }

    const settings = AppState.settings;
    const mode = normalizeBarMode(settings.statsBar);
    title.textContent = `Case stats · ${getAlgsetDisplayLabel(AppState.activeTrainingJSON)}`;

    const segButtons = [
        ['all', 'All'], ['solved', 'Solved'], ['flipped', 'Flipped'], ['split', 'Split']
    ].map(([key, label]) => {
        const tips = { ...BAR_TIPS, split: 'One row per case and bar state' };
        return `<button type="button" class="stats-seg-btn${mode === key ? ' active' : ''}" title="${escapeAttribute(tips[key])}" onclick="setStatsBar('${key}')">${label}</button>`;
    }).join('');

    body.innerHTML = `
        <div class="stats-summary" id="statsSummary" aria-label="Training summary" aria-live="polite"></div>
        <div class="stats-toolbar">
            <div class="stats-seg" role="group" aria-label="Bar state">
                <span class="stats-seg-label">Bar</span>${segButtons}
            </div>
            <select class="stats-select" onchange="setStatsSort(this.value)" aria-label="Sort">
                <option value="slowest" ${settings.statsSort === 'slowest' ? 'selected' : ''}>Slowest</option>
                <option value="fastest" ${settings.statsSort === 'fastest' ? 'selected' : ''}>Fastest</option>
                <option value="consistency" ${settings.statsSort === 'consistency' ? 'selected' : ''}>Least consistent</option>
                <option value="solves" ${settings.statsSort === 'solves' ? 'selected' : ''}>Most solves</option>
                <option value="name" ${settings.statsSort === 'name' ? 'selected' : ''}>Name</option>
            </select>
            <button type="button" id="statsOptionsBtn" class="stats-icon-btn" title="Stat settings" onclick="closeStatsModal(); openSettingsModal('stats')">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="9" cy="7" r="2.2" fill="var(--panel-bg)"/><circle cx="15" cy="17" r="2.2" fill="var(--panel-bg)"/></svg><span>Stat settings</span>
            </button>
        </div>
        <div class="stats-table" id="statsList"></div>
        <div class="stats-footer stats-list-footer">
            <button type="button" class="stats-danger-btn" onclick="resetStats()">Reset stats…</button>
            <button type="button" class="stats-link-btn" onclick="selectRedCases()" title="Select red cases to train them">Train the red cases</button>
        </div>
    `;
    renderStatsList();
}

function openStatsModal() {
    if (document.getElementById('statsModal')) return;
    statsDetailKey = null;
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.id = 'statsModal';
    modal.innerHTML = `
        <div class="modal-content settings-popup-inner stats-modal">
            <div class="modal-header">
                <h2 id="statsTitle">Case stats</h2>
                <button class="close-btn" onclick="closeStatsModal()">×</button>
            </div>
            <div class="modal-body stats-body" id="statsBody"></div>
        </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeStatsModal();
    });
    renderStatsView();
}

window.openStatsModal = openStatsModal;

function closeStatsModal() {
    document.getElementById('statsModal')?.remove();
    statsDetailKey = null;
    // The case selector may be open underneath: refresh its lights, buttons and counter.
    if (document.getElementById('caseTree')) {
        const holders = [
            document.getElementById('caseTree'),
            ...document.querySelectorAll('.case-selection-content, .case-selection-content .modal-body')
        ];
        const tops = holders.map((el) => el.scrollTop);
        renderCaseTree();
        holders.forEach((el, i) => { el.scrollTop = tops[i]; });
        updateSelectedCaseCountDisplay();
    }
}

window.closeStatsModal = closeStatsModal;

// Open the times of one case straight from the case selector.
window.openCaseStats = function(key) {
    document.getElementById('statsModal')?.remove();
    openStatsModal();
    window.openStatsCase(key);
};

window.openStatsCase = function(key) {
    // In split mode a row key looks like "<case>|solved" or "<case>|flipped".
    const cut = key.lastIndexOf('|');
    const suffix = cut > 0 ? key.slice(cut + 1) : '';
    const isSplitKey = suffix === 'solved' || suffix === 'flipped';
    const mode = normalizeBarMode(AppState.settings.statsBar);
    statsDetailKey = isSplitKey ? key.slice(0, cut) : key;
    statsDetailBar = isSplitKey ? suffix : (mode === 'solved' || mode === 'flipped' ? mode : 'all');
    renderStatsView();
};

window.closeStatsCase = function() {
    statsDetailKey = null;
    renderStatsView();
};

window.setStatsDetailBar = function(bar) {
    statsDetailBar = bar;
    renderStatsView();
};

window.deleteCaseTime = function(index) {
    const name = AppState.activeTrainingJSON;
    const times = AppState.sessionTimes[name];
    if (!Array.isArray(times) || !times[index]) return;
    times.splice(index, 1);
    saveSessionTimes();
    refreshTimerAfterTimesChange();
    renderStatsView();
};

window.deleteCaseTimes = function() {
    const name = AppState.activeTrainingJSON;
    const stat = buildCaseStatsIndex(name, 'all').get(statsDetailKey);
    if (!stat) return;
    const chosen = getBarGroups(stat)[statsDetailBar] || stat.entries;
    if (chosen.length === 0) return;
    const scope = statsDetailBar === 'all' ? 'of this case' : `(${BAR_LABELS[statsDetailBar].toLowerCase()}) of this case`;
    if (!window.confirm(`Delete the ${chosen.length} saved time${chosen.length === 1 ? '' : 's'} ${scope}? This cannot be undone.`)) return;
    const drop = new Set(chosen.map((entry) => entry.index));
    AppState.sessionTimes[name] = (AppState.sessionTimes[name] || []).filter((_, index) => !drop.has(index));
    saveSessionTimes();
    statsDetailBar = 'all';
    refreshTimerAfterTimesChange();
    renderStatsView();
};

// Delete every saved time of the active algset.
window.resetStats = function() {
    const name = AppState.activeTrainingJSON;
    const times = AppState.sessionTimes[name];
    if (!name || !Array.isArray(times) || times.length === 0) {
        showFloatingMessage('There are no times to reset', 'info');
        return;
    }
    const label = getAlgsetDisplayLabel(name);
    if (!window.confirm(`Delete all ${times.length} saved times of "${label}"? This cannot be undone.`)) return;
    AppState.sessionTimes[name] = [];
    saveSessionTimes();
    statsDetailKey = null;
    refreshTimerAfterTimesChange();
    renderStatsView();
};

window.setStatsLights = function(enabled) {
    AppState.settings.statsLights = Boolean(enabled);
    saveSettings();
    const limits = document.getElementById('statsLightLimits');
    if (limits) limits.disabled = !AppState.settings.statsLights;
    renderStatsView();
};

// Switch between coloring by consistency (σ) and by average time.
window.setStatsLightMode = function(mode) {
    AppState.settings.statsLightMode = mode === 'time' ? 'time' : 'sd';
    saveSettings();
    const limits = document.getElementById('statsLightLimits');
    if (limits) limits.innerHTML = renderStatsLimitsMarkup();
    const windowRow = document.getElementById('statsWindowRow');
    if (windowRow) windowRow.hidden = getStatsLightMode() !== 'time';
    const hint = document.getElementById('statsLightHint');
    if (hint) hint.textContent = getStatsLightHint();
    renderStatsView();
};

// How many of the latest solves of each case the average-time mode uses (0 = all).
window.setStatsTimeWindow = function(value) {
    const n = Math.floor(Number(value));
    AppState.settings.lightTimeWindow = Number.isFinite(n) && n > 0 ? n : 0;
    saveSettings();
    const input = document.getElementById('lightWindowInput');
    if (input) input.value = AppState.settings.lightTimeWindow;
    const hint = document.getElementById('statsLightHint');
    if (hint) hint.textContent = getStatsLightHint();
    renderStatsView();
};

window.setStatsLimit = function(kind, value) {
    const keys = getStatsLimitKeys();
    const seconds = Number(value);
    const greenInput = document.getElementById('lightGreenInput');
    const redInput = document.getElementById('lightRedInput');
    if (!Number.isFinite(seconds) || seconds < 0) {
        if (greenInput) greenInput.value = AppState.settings[keys.green];
        if (redInput) redInput.value = AppState.settings[keys.red];
        return;
    }
    // Keep green <= red: moving one limit past the other drags the other along.
    if (kind === 'green') {
        AppState.settings[keys.green] = seconds;
        if (seconds > AppState.settings[keys.red]) AppState.settings[keys.red] = seconds;
    } else {
        AppState.settings[keys.red] = seconds;
        if (seconds < AppState.settings[keys.green]) AppState.settings[keys.green] = seconds;
    }
    saveSettings();
    if (greenInput) greenInput.value = AppState.settings[keys.green];
    if (redInput) redInput.value = AppState.settings[keys.red];
    const yellowRange = document.getElementById('statsYellowRange');
    if (yellowRange) yellowRange.textContent = `${AppState.settings[keys.green]}–${AppState.settings[keys.red]} s`;
    renderStatsView();
};

window.setStatsBar = function(mode) {
    AppState.settings.statsBar = normalizeBarMode(mode);
    saveSettings();
    renderStatsView();
};

window.setStatsSort = function(sort) {
    AppState.settings.statsSort = sort;
    saveSettings();
    renderStatsList();
};

// Turn the red (inconsistent) cases into the current selection, e.g. to drill them.
window.selectRedCases = function() {
    const name = AppState.activeTrainingJSON;
    const tree = getTrainingJSONData(name);
    if (!name || !tree) return;
    const mode = normalizeBarMode(AppState.settings.statsBar);
    const redPaths = [...new Set(
        [...buildCaseStatsIndex(name, mode).values()]
            .filter((stat) => stat.path && getStatsLight(stat) === 'red')
            .map((stat) => stat.path)
    )];
    const cases = redPaths
        .map((path) => {
            const current = getTrainingCaseByPath(tree, path);
            return current ? { ...current, _path: path, _jsonName: name } : null;
        })
        .filter(Boolean);
    if (cases.length === 0) {
        showFloatingMessage('No red cases right now', 'info');
        return;
    }
    AppState.selectedCases = cases;
    AppState.drillComplete = false;
    AppState.drillSummary = '';
    saveSelectedCases();
    closeStatsModal();
    void generateNewScramble();
};

// Import JSON modal
window.openImportJSONModal = function () {
    const modal = document.createElement('div');
    modal.className = 'modal active';
    modal.innerHTML = `
                <div class="modal-content">
                    <div class="modal-header">
                        <h2>Import Training JSON</h2>
                        <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
                    </div>
                    <div class="modal-body">
                        <div class="settings-group">
                            <label class="settings-label">JSON Name</label>
                            <input type="text" id="importJSONName" class="settings-input" placeholder="Enter a name for this training set" style="margin-bottom: 12px;">
                        </div>
                        <div class="settings-group">
                            <label class="settings-label">Paste JSON or Drag & Drop File</label>
                            <textarea class="settings-input import-drop-textarea" id="importJSONInput" placeholder="Paste your JSON here..."
                                ondragover="event.preventDefault();"
                                ondrop="handleJSONFileDrop(event)"
                                style="min-height: 300px; font-family: 'Courier New', monospace;"></textarea>
                        </div>
                        <div class="button-group">
                            <button class="btn btn-secondary" onclick="this.closest('.modal').remove()">Cancel</button>
                            <button class="btn btn-primary" onclick="importTrainingJSON()">Import</button>
                        </div>
                    </div>
                </div>
            `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
        }
    });
};

window.handleJSONFileDrop = function (event) {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file && file.type === 'application/json') {
        const reader = new FileReader();
        reader.onload = function (e) {
            document.getElementById('importJSONInput').value = e.target.result;
            if (!document.getElementById('importJSONName').value) {
                document.getElementById('importJSONName').value = file.name.replace('.json', '');
            }
        };
        reader.readAsText(file);
    }
};

window.importTrainingJSON = function () {
    const name = document.getElementById('importJSONName').value.trim();
    const jsonText = document.getElementById('importJSONInput').value.trim();

    if (!name) {
        showFloatingMessage('Please enter a name for this training set', 'error');
        return;
    }

    if (!jsonText) {
        showFloatingMessage('Please paste or drop a JSON file', 'error');
        return;
    }

    try {
        const parsed = JSON.parse(jsonText);
        importTrainingJSONData(name, parsed, { activate: true, selectAll: true });

        showFloatingMessage('Training JSON imported successfully!', 'success');
        setTimeout(() => {
            document.querySelector('.modal').remove();
            renderApp();
            void generateNewScramble();
        }, 500);
    } catch (error) {
        showFloatingMessage('Invalid JSON: ' + error.message, 'error');
    }
};

window.setActiveTrainingJSON = function (name) {
    activateTrainingJSON(name, { selectAllWhenMissing: true });
    document.querySelector('.modal').remove();
    openSettingsModal();
    renderApp();
};

window.removeTrainingJSON = function (name) {
    if (isDefaultTrainingAlgset(name)) return;
    showConfirmationModal(
        'Remove Training Set',
        `Remove training set "${name}"?`,
        async () => {
            delete AppState.trainingJSONs[name];
            delete AppState.trainingJSONMetadata[getTrainingMetadataKey(name)];
            delete AppState.trainingJSONMetadata[name];
            delete AppState.selectedCasesByAlgset[name];
            if (AppState.activeTrainingJSON === name) {
                AppState.activeTrainingJSON = getFirstAvailableTrainingAlgsetName();
                if (isDefaultTrainingAlgset(AppState.activeTrainingJSON)) await ensureDefaultTrainingAlgset(AppState.activeTrainingJSON);
                if (AppState.activeTrainingJSON) activateTrainingJSON(AppState.activeTrainingJSON, { selectAllWhenMissing: true });
                else AppState.selectedCases = [];
            }
            saveTrainingJSONs();
            saveSelectedCases();
            document.querySelector('.modal').remove();
            openSettingsModal();
            renderApp();
        }
    );
};

function openHintModal() {
    const modal = document.createElement('div');
    modal.className = 'modal active';
    const current = AppState.currentScramble;
    modal.innerHTML = `
        <div class="modal-content hint-popup-inner">
            <div class="modal-header">
                <h2>${current?.caseName || 'Hint'}</h2>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body hint-body">
                ${current?.alg ? `<pre>${escapeHtml(current.alg)}</pre>` : '<p>No algorithm hint for this case.</p>'}
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.remove();
        }
    });
}

Object.assign(window, {
    initApp,
    openSettingsModal,
    openAboutModal,
    openHelpModal,
    openHintModal
});

export {
    AppState,
    DEFAULT_ALGSET,
    USER_CONTROL_SECTIONS,
    activateTrainingJSON,
    applyUserControlOverrides,
    importTrainingJSONData,
    initApp,
    renderApp,
    generateNewScramble,
    setupEventListeners,
    saveDevelopingJSONs,
    saveDevelopingRoot,
    saveLastScreen
};
