import { writeScanSnapshot } from './scan-store.js';

// Only alive during a severe foreground episode. A delayed worker clock
// suggests suspension of the whole device, not a blocked page.
let token, timer, lastBeat, lastCheck, challenged;
self.onmessage = ({ data }) => {
    if (data === 'finish') {
        clearInterval(timer);
        self.postMessage('done');
        return;
    }
    lastBeat = lastCheck = Date.now();
    challenged = false;
    if (timer) return;
    token = data;
    timer = setInterval(async () => {
        const now = Date.now();
        const gap = now - lastCheck;
        lastCheck = now;
        const continuous = gap >= 0 && gap <= 3000;
        if (continuous && now - lastBeat < 15000) {
            if (!challenged && now - lastBeat >= 3000) {
                challenged = true;
                self.postMessage('probe');
            }
            return;
        }
        clearInterval(timer);
        if (continuous && challenged) {
            await writeScanSnapshot('perf-stall-v1', token);
        }
        self.postMessage('done');
    }, 1000);
};
