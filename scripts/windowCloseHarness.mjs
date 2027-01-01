// Real components and the real close handler in Node; only the disk, the IPC bridge and the DOM are doubles.
import 'react/jsx-runtime';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

export const boundary = globalThis.__windowClose = {};
const real = path => `export * from '${new URL(`../node_modules/${path}`, import.meta.url).href}';`;
const doubles = {
  'react-dom': 'export const createPortal = children => children; export const flushSync = run => run();',
  'react-i18next': 'export function Trans() {} export const initReactI18next = { type: "3rdParty", init() {} }; export const useTranslation = () => ({ t: key => key });',
  '@tauri-apps/plugin-fs': `${real('@tauri-apps/plugin-fs/dist-js/index.js')} export const readFile = async () => new Uint8Array(); export const exists = async () => false;`,
  '@tauri-apps/api/core': `${real('@tauri-apps/api/core.js')} export const invoke = (...args) => globalThis.__windowClose.invoke(...args);`,
  '@tauri-apps/api/event': 'export const listen = async () => () => {};',
};
// Loaded from CommonJS, it would bypass the React double; no gesture is played here.
const dragAndDrop = ['closestCenter', 'useDroppable', 'DndContext', 'DragOverlay', 'useSensors', 'useSensor', 'PointerSensor', 'useDraggable', 'KeyboardSensor',
  'arrayMove', 'CSS', 'useSortable', 'sortableKeyboardCoordinates', 'verticalListSortingStrategy', 'SortableContext', 'pointerWithin', 'MeasuringStrategy', 'horizontalListSortingStrategy']
  .map(name => `export const ${name} = () => ({});`).join('');
for (const name of ['core', 'sortable', 'utilities']) doubles[`@dnd-kit/${name}`] = dragAndDrop;
const modules = {
  '/common/Dialog.jsx': 'export const ErrorDialogProvider = ({ children }) => children; export const useErrorDialog = () => ({}); export const useOptionalErrorDialog = useErrorDialog; export const Dialog = () => null; export const ContentDialog = Dialog;',
  '/store/ProjectContext.js': "import { createContext } from 'react'; export const ProjectContext = createContext({}); export const useProjectContext = () => ({});",
  '/ImageEditorModal/imageEditorExport.js': 'export const exportEditedImage = (...args) => globalThis.__windowClose.exportImage(...args);',
  '/pictograms/appPictogramBatch.js': `export const prepareAppPictogramBatch = (...args) => globalThis.__windowClose.prepare(...args);
    export const applyAppPictogramBatch = (...args) => globalThis.__windowClose.apply(...args);`,
};
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(doubles, specifier)) return { url: `data:text/javascript,${encodeURIComponent(doubles[specifier])}`, shortCircuit: true };
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) {
      for (const suffix of ['.js', '.jsx', '/index.js']) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (existsSync(url)) return next(url.href, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const double = Object.entries(modules).find(([suffix]) => url.endsWith(suffix));
    if (double) return { format: 'module', source: double[1], shortCircuit: true };
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (url.endsWith('.json')) return { format: 'json', source: readFileSync(fileURLToPath(url), 'utf8'), shortCircuit: true };
    if (url.endsWith('/src/i18n/index.js')) return { format: 'module', source: readFileSync(fileURLToPath(url), 'utf8').replaceAll('import.meta.env.DEV', 'false'), shortCircuit: true };
    if (!url.endsWith('.jsx')) return next(url, context);
    const path = fileURLToPath(url);
    return { format: 'module', shortCircuit: true, source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code };
  },
});

const { createWindowCloseHandler } = await import('../src/hooks/useWindowCloseGuard.js');
export const settle = () => new Promise(resolve => setImmediate(resolve));

export function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree && typeof tree === 'object' ? [tree, ...nodes(tree.props?.children)] : [];
}

class TestElement {
  isConnected = true;

  constructor(contains = () => false) { this.contains = contains; }

  focus() { document.activeElement = this; }
}

export function environment(t) {
  if (boundary.test === t) return boundary.dom;
  boundary.test = t;
  const names = ['window', 'document', 'HTMLElement', 'requestAnimationFrame'];
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  globalThis.window = new EventTarget();
  globalThis.HTMLElement = TestElement;
  globalThis.document = { activeElement: null, body: null, getElementById: () => null };
  globalThis.requestAnimationFrame = () => 0;
  const mounted = boundary.mounted = [];
  t.after(() => {
    mounted.forEach(hook => hook.unmount());
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  });
  return boundary.dom = { element: contains => new TestElement(contains) };
}

/** A component unmounted before the environment goes. */
export function mount(component) {
  const hook = runner(component);
  boundary.mounted.push(hook);
  return hook;
}

/** Mounts `component` beside the close handler; `calls` keeps the order of what closing did. */
export function closing(component) {
  const hook = mount(component);
  const calls = [];
  const render = () => {
    hook.render();
    hook.flush();
    const tree = nodes(hook.render());
    hook.flush();
    return tree;
  };
  const current = {
    saveHandlerRef: { current: null },
    askSaveBeforeLeave: async () => { calls.push('save'); return true; },
    beforeClose: async () => calls.push('cleanup'),
  };
  const handler = createWindowCloseHandler({ readCurrent: () => current, win: { destroy: async () => calls.push('destroy') } });
  return {
    hook, calls, current, render,
    close: () => handler({ preventDefault() {} }),
    question: () => render().find(node => node.props?.onDiscard)?.props,
  };
}
