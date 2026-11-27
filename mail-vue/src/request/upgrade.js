import http from '@/axios/index.js';

export function upgradeInfo(refresh) {
    return http.get(`/upgrade/info${refresh ? '?refresh=1' : ''}`)
}

export function upgradeConfigQuery() {
    return http.get('/upgrade/config')
}

export function upgradeConfigSave(data) {
    return http.put('/upgrade/config', data)
}

export function upgradeRun() {
    return http.post('/upgrade/run', {})
}

export function upgradeStatus() {
    return http.get('/upgrade/status')
}

export function upgradeStatusReset() {
    return http.delete('/upgrade/status')
}
