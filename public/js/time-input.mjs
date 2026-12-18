import { html, useState, useEffect } from '/vendor/htm-preact.mjs';
import { parseTime } from './common.mjs';

// A 24-hour time box. The browser's own time picker follows the device's settings and
// shows AM/PM on most phones here, so this is a plain box instead: type 0700, 7:00 or just
// 7 and it becomes 07:00. `onChange` gets 'HH:MM', or '' while what is typed is not a time.
export function TimeInput({ value, onChange, id, required = true, ...rest }) {
    const [text, setText] = useState(value || '');
    useEffect(() => {
        if (parseTime(text) !== (value || null)) setText(value || '');
    }, [value]);
    const type = (e) => {
        setText(e.target.value);
        onChange(parseTime(e.target.value) || '');
    };
    const tidy = () => {
        const t = parseTime(text);
        if (t) setText(t);
    };
    return html`<input id=${id} class="time-input" type="text" inputmode="numeric" autocomplete="off" maxlength="5"
        placeholder="HH:MM" title="24-hour time, like 07:00 or 1930" pattern="([01]?[0-9]|2[0-3])([:.]?[0-5][0-9])?"
        required=${required} value=${text} onInput=${type} onBlur=${tidy} ...${rest} />`;
}
