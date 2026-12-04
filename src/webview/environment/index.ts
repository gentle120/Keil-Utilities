import '../shared/base.css';
import '../shared/styles/layout.css';
import '../shared/styles/components.css';
import './environment.css';
import './environment-app.js';

const root = document.querySelector<HTMLElement>('#root') ?? document.body;
root.appendChild(document.createElement('ku-environment-app'));
