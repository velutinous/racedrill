// Programmatic API.
export { loadScenarioFile, loadScenarioText, validateScenario, ScenarioError } from './scenario/load.js';
export { runScenario, RunError } from './engine/run.js';
export { reduceScenario } from './reduce/reduce.js';
export { exportBundle } from './reduce/export.js';
export { buildReport } from './viewer/report.js';
export { summariseBatch, wilson } from './engine/stats.js';
export { Store } from './record/store.js';
export { createShop } from './fixtures/shop.js';
export { evaluate, explain } from './expr/eval.js';
export { VERSION } from './version.js';
