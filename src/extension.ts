// Entry shim. The activation implementation lives in src/app/activate.ts;
// this file exists so package.json main keeps resolving while the giant
// activate() closure is decomposed domain by domain.
export { activate } from './app/activate';
