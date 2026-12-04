import '../shared/base.css';
import '../shared/styles/layout.css';
import '../shared/styles/components.css';
import './settings.css';
import './settings-app.js';

const root = document.getElementById('root') ?? (() => {
    const host = document.createElement('div');
    host.id = 'root';
    document.body.appendChild(host);
    return host;
})();
root.appendChild(document.createElement('ku-settings-app'));
