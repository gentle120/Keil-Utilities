import '../shared/base.css';
import '../shared/styles/layout.css';
import '../shared/styles/components.css';
import '../shared/styles/workbench.css';
import './report.css';
import './report-app.js';

const root = document.getElementById('root')!;
root.appendChild(document.createElement('ku-report-app'));
