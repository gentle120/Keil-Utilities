const settingsText = (() => {
    const trimParts = parts => parts.map(part => part.trim()).filter(Boolean);

    function defineParts(text) {
        const parts = [];
        let depth = 0;
        let quote = '';
        let start = 0;
        for (let index = 0; index < text.length; index++) {
            const character = text[index];
            if (quote) {
                if (character === '\\') index++;
                else if (character === quote) quote = '';
            } else if (character === '"' || character === "'") {
                quote = character;
            } else if (character === '(') {
                depth++;
            } else if (character === ')' && depth > 0) {
                depth--;
            } else if (character === ',' && depth === 0) {
                parts.push(text.slice(start, index));
                start = index + 1;
            }
        }
        parts.push(text.slice(start));
        return parts;
    }

    const splitDefines = text => trimParts(defineParts(text));
    const joinDefines = lines => trimParts(lines).join(',');
    function serializeDefines(text, original, baseline = splitDefines(original).join('\n')) {
        return text === baseline ? original : joinDefines(text.split(/\r?\n/));
    }

    function definesForPaste(text) {
        if (/[\r\n]/.test(text)) return;
        const parts = defineParts(text);
        if (parts.length > 1) return trimParts(parts).join('\n');
    }

    return { splitDefines, joinDefines, serializeDefines, definesForPaste };
})();

if (typeof module !== 'undefined') module.exports = settingsText;
