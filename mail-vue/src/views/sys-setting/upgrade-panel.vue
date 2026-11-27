<template>
  <div class="settings-card upgrade-card">
    <div class="card-title">
      <span>{{ txt.title }}</span>
      <el-tag v-if="info.hasUpdate" size="small" type="warning" effect="dark" class="title-tag">
        {{ txt.newVersion }}
      </el-tag>
      <el-tag v-else-if="info.latestVersion" size="small" type="success" effect="plain" class="title-tag">
        {{ txt.upToDate }}
      </el-tag>
    </div>

    <div class="card-content">
      <div class="setting-item">
        <div><span>{{ txt.current }}</span></div>
        <div>
          <span class="ver">{{ info.currentVersion || '-' }}</span>
        </div>
      </div>

      <div class="setting-item">
        <div>
          <span>{{ txt.latest }}</span>
          <el-tooltip :content="txt.checkTip" placement="top">
            <Icon icon="mdi:information-outline" width="15" height="15" class="hint"/>
          </el-tooltip>
        </div>
        <div>
          <span class="ver">{{ info.latestVersion || (info.error ? '—' : '...') }}</span>
          <el-button size="small" text :loading="checking" @click="checkUpdate">
            {{ txt.check }}
          </el-button>
        </div>
      </div>

      <div class="setting-item" v-if="info.release && info.release.publishedAt">
        <div><span>{{ txt.publishedAt }}</span></div>
        <div><span class="ver small">{{ formatDate(info.release.publishedAt) }}</span></div>
      </div>

      <div class="release-box" v-if="info.release && info.release.body">
        <div class="release-head" @click="showLog = !showLog">
          <span>{{ txt.changeLog }}</span>
          <Icon :icon="showLog ? 'mdi:chevron-up' : 'mdi:chevron-down'" width="18" height="18"/>
        </div>
        <pre v-show="showLog" class="release-body">{{ info.release.body }}</pre>
      </div>

      <el-alert v-if="info.error" :title="info.error" type="warning" :closable="false" show-icon class="alert"/>

      <div class="action-row">
        <el-button type="primary" :loading="running" :disabled="job && job.status === 'building'" @click="startUpgrade">
          <template #icon>
            <Icon icon="mdi:rocket-launch-outline" width="18" height="18"/>
          </template>
          {{ job && job.status === 'building' ? txt.upgrading : txt.upgrade }}
        </el-button>
        <el-button @click="openConfig">
          <template #icon>
            <Icon icon="fluent:settings-48-regular" width="16" height="16"/>
          </template>
          {{ txt.config }}
        </el-button>
        <el-button v-if="job" text @click="clearJob">{{ txt.clear }}</el-button>
      </div>

      <div class="repo-line">
        <Icon icon="codicon:github-inverted" width="16" height="16"/>
        <span v-if="info.config.configured">{{ info.config.owner }}/{{ info.config.repo }} · {{ info.config.branch }}</span>
        <span v-else class="unset">{{ txt.notConfigured }}</span>
      </div>

      <div class="job-box" v-if="job">
        <div class="job-head">
          <el-tag size="small" :type="jobTagType" effect="light">{{ jobLabel }}</el-tag>
          <span class="job-time" v-if="job.startedAt">{{ formatDate(job.startedAt) }}</span>
          <a v-if="job.runUrl" :href="job.runUrl" target="_blank" class="job-link">{{ txt.viewLog }}</a>
        </div>

        <el-steps :active="stepActive" simple class="steps" v-if="job.status !== 'failed'">
          <el-step :title="txt.step1"/>
          <el-step :title="txt.step2"/>
          <el-step :title="txt.step3"/>
        </el-steps>

        <div class="job-tip" v-if="job.status === 'building'">{{ job.note || txt.buildingTip }}</div>
        <div class="job-tip success" v-if="job.status === 'success'">{{ txt.successTip }}</div>
        <div class="job-tip error" v-if="job.status === 'failed'">{{ job.error }}</div>
      </div>
    </div>

    <el-dialog v-model="configShow" :title="txt.configTitle" width="520px" append-to-body>
      <el-form label-position="top" class="config-form">
        <el-form-item :label="txt.tokenLabel">
          <el-input v-model="form.token" type="password" show-password
                    :placeholder="info.config.tokenSet ? txt.tokenKeep : 'ghp_xxx / github_pat_xxx'"/>
          <div class="form-tip">{{ txt.tokenTip }}</div>
        </el-form-item>
        <div class="form-grid">
          <el-form-item :label="txt.ownerLabel">
            <el-input v-model="form.owner" placeholder="your-name"/>
          </el-form-item>
          <el-form-item :label="txt.repoLabel">
            <el-input v-model="form.repo" placeholder="cloud-mail"/>
          </el-form-item>
          <el-form-item :label="txt.branchLabel">
            <el-input v-model="form.branch" placeholder="main"/>
          </el-form-item>
          <el-form-item :label="txt.workflowLabel">
            <el-input v-model="form.workflow" :placeholder="txt.workflowPlaceholder"/>
            <div class="form-tip">{{ txt.workflowTip }}</div>
          </el-form-item>
        </div>
      </el-form>
      <template #footer>
        <el-button @click="configShow = false">{{ txt.cancel }}</el-button>
        <el-button type="primary" :loading="saving" @click="saveConfig">{{ txt.save }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import {computed, defineOptions, onBeforeUnmount, onMounted, reactive, ref} from 'vue';
import {Icon} from '@iconify/vue';
import {useI18n} from 'vue-i18n';
import {
  upgradeConfigSave,
  upgradeInfo,
  upgradeRun,
  upgradeStatus,
  upgradeStatusReset
} from '@/request/upgrade.js';

defineOptions({
  name: 'upgrade-panel'
});

const {locale} = useI18n();

const dict = {
  zh: {
    title: '系统升级',
    current: '当前版本',
    latest: '最新版本',
    check: '检查更新',
    checkTip: '从 GitHub 获取上游最新发布版本',
    newVersion: '有新版本',
    upToDate: '已是最新',
    publishedAt: '发布时间',
    changeLog: '新版本内容',
    upgrade: '一键升级',
    upgrading: '升级中',
    config: '升级配置',
    clear: '清除状态',
    notConfigured: '未配置仓库，点击「升级配置」填写 GitHub 仓库与 Token',
    configTitle: '升级配置',
    tokenLabel: 'GitHub Token',
    tokenKeep: '已保存，留空表示不修改',
    tokenTip: '需要 repo 权限（Contents 读写 + Actions 读写）。只保存在你的 KV 中，AES 加密存储。',
    ownerLabel: '仓库所有者',
    repoLabel: '仓库名',
    branchLabel: '分支',
    workflowLabel: '部署工作流（可留空）',
    workflowPlaceholder: '留空 = Cloudflare 自动构建',
    workflowTip: '用 Cloudflare Workers 自动构建（推送即部署）就留空；只有当你用 GitHub Actions 部署时才填 deploy-cloudflare.yml。',
    save: '保存',
    cancel: '取消',
    step1: '同步上游代码',
    step2: '触发构建',
    step3: '部署上线',
    viewLog: '查看构建日志',
    buildingTip: '正在构建部署，通常需要 2~5 分钟。完成后刷新页面即可使用新版本。',
    successTip: '升级完成，请刷新页面加载新版本。',
    confirmTitle: '确认升级',
    confirmText: '将从 GitHub 上游合并最新代码到你的仓库，并触发自动构建部署。升级期间站点可能短暂不可用，确定继续？',
    confirmBtn: '开始升级',
    saved: '配置已保存',
    started: '升级已开始',
    statusRunning: '进行中',
    statusSuccess: '已完成',
    statusFailed: '失败',
    needConfig: '请先完成升级配置',
    dirtyRefresh: '版本已更新，建议刷新页面'
  },
  en: {
    title: 'System Upgrade',
    current: 'Current version',
    latest: 'Latest version',
    check: 'Check',
    checkTip: 'Fetch the latest release from GitHub',
    newVersion: 'Update available',
    upToDate: 'Up to date',
    publishedAt: 'Published',
    changeLog: 'Release notes',
    upgrade: 'Upgrade now',
    upgrading: 'Upgrading',
    config: 'Settings',
    clear: 'Clear',
    notConfigured: 'No repository configured. Open Settings to fill in your GitHub repo and token.',
    configTitle: 'Upgrade settings',
    tokenLabel: 'GitHub Token',
    tokenKeep: 'Saved, leave empty to keep',
    tokenTip: 'Needs repo scope (Contents + Actions read/write). Stored encrypted in your own KV.',
    ownerLabel: 'Owner',
    repoLabel: 'Repository',
    branchLabel: 'Branch',
    workflowLabel: 'Workflow file (optional)',
    workflowPlaceholder: 'empty = Cloudflare auto build',
    workflowTip: 'Leave empty when Cloudflare Workers Builds deploys on push. Only fill deploy-cloudflare.yml if you deploy with GitHub Actions.',
    save: 'Save',
    cancel: 'Cancel',
    step1: 'Sync upstream',
    step2: 'Trigger build',
    step3: 'Deploy',
    viewLog: 'Build log',
    buildingTip: 'Building and deploying, usually takes 2-5 minutes. Refresh the page when done.',
    successTip: 'Upgrade finished. Refresh the page to load the new version.',
    confirmTitle: 'Confirm upgrade',
    confirmText: 'This merges the latest upstream code into your repository and triggers a rebuild. The site may be briefly unavailable. Continue?',
    confirmBtn: 'Upgrade',
    saved: 'Saved',
    started: 'Upgrade started',
    statusRunning: 'Running',
    statusSuccess: 'Success',
    statusFailed: 'Failed',
    needConfig: 'Please configure the upgrade settings first',
    dirtyRefresh: 'Version updated, please refresh the page'
  }
};

const txt = computed(() => dict[locale.value === 'zh' ? 'zh' : 'en']);

const info = reactive({
  currentVersion: '',
  latestVersion: '',
  hasUpdate: false,
  release: null,
  error: null,
  config: {owner: '', repo: '', branch: 'main', workflow: '', mode: 'builds', tokenSet: false, configured: false}
});

const loading = ref(false);
const checking = ref(false);
const saving = ref(false);
const running = ref(false);
const showLog = ref(false);
const configShow = ref(false);
const job = ref(null);

const form = reactive({
  owner: '',
  repo: '',
  branch: 'main',
  workflow: '',
  token: ''
});

let timer = null;

const jobTagType = computed(() => {
  if (!job.value) return 'info';
  if (job.value.status === 'success') return 'success';
  if (job.value.status === 'failed') return 'danger';
  return 'warning';
});

const jobLabel = computed(() => {
  if (!job.value) return '';
  const t = txt.value;
  if (job.value.status === 'success') return t.statusSuccess;
  if (job.value.status === 'failed') return t.statusFailed;
  return t.statusRunning;
});

const stepActive = computed(() => {
  const step = job.value?.step;
  if (step === 'sync') return 0;
  if (step === 'dispatch') return 1;
  if (step === 'build') return 2;
  if (step === 'done') return 3;
  return 0;
});

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (isNaN(date.getTime())) return value;
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function applyInfo(data) {
  if (!data) return;
  Object.assign(info, data);
}

async function loadInfo(refresh) {
  try {
    const data = await upgradeInfo(refresh);
    applyInfo(data);
  } catch (e) {
    console.error('获取升级信息失败', e);
  }
}

async function checkUpdate() {
  checking.value = true;
  try {
    await loadInfo(true);
  } finally {
    checking.value = false;
  }
}

async function loadStatus(silent) {
  try {
    const data = await upgradeStatus();
    if (data) {
      job.value = data;
      if (data.status === 'success') {
        stopPolling();
        await loadInfo(true);
        if (!silent) {
          ElMessage({message: txt.value.successTip, type: 'success', grouping: true});
        }
      } else if (data.status === 'failed') {
        stopPolling();
      }
    }
  } catch (e) {
    console.error('获取升级状态失败', e);
  }
}

function startPolling() {
  stopPolling();
  timer = setInterval(() => loadStatus(true), 6000);
}

function stopPolling() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function openConfig() {
  form.owner = info.config.owner || '';
  form.repo = info.config.repo || '';
  form.branch = info.config.branch || 'main';
  form.workflow = info.config.workflow || '';
  form.token = '';
  configShow.value = true;
}

async function saveConfig() {
  if (!form.owner.trim() || !form.repo.trim()) {
    ElMessage({message: txt.value.ownerLabel + ' / ' + txt.value.repoLabel, type: 'warning', grouping: true});
    return;
  }
  if (!form.token.trim() && !info.config.tokenSet) {
    ElMessage({message: txt.value.tokenLabel, type: 'warning', grouping: true});
    return;
  }
  saving.value = true;
  try {
    const data = await upgradeConfigSave({
      owner: form.owner.trim(),
      repo: form.repo.trim(),
      branch: form.branch.trim() || 'main',
      workflow: form.workflow.trim(),
      token: form.token.trim()
    });
    info.config = data;
    configShow.value = false;
    ElMessage({message: txt.value.saved, type: 'success', grouping: true});
  } catch (e) {
    console.error(e);
  } finally {
    saving.value = false;
  }
}

async function startUpgrade() {
  if (!info.config.configured) {
    ElMessage({message: txt.value.needConfig, type: 'warning', grouping: true});
    openConfig();
    return;
  }

  try {
    await ElMessageBox.confirm(txt.value.confirmText, txt.value.confirmTitle, {
      confirmButtonText: txt.value.confirmBtn,
      cancelButtonText: txt.value.cancel,
      type: 'warning'
    });
  } catch (e) {
    return;
  }

  running.value = true;
  try {
    const data = await upgradeRun();
    job.value = data;
    ElMessage({message: txt.value.started, type: 'success', grouping: true});
    startPolling();
  } catch (e) {
    console.error(e);
    await loadStatus(true);
  } finally {
    running.value = false;
  }
}

async function clearJob() {
  try {
    await upgradeStatusReset();
  } catch (e) {
    console.error(e);
  }
  job.value = null;
  stopPolling();
}

onMounted(async () => {
  await loadInfo(false);
  await loadStatus(true);
  if (job.value && job.value.status === 'building') {
    startPolling();
  }
});

onBeforeUnmount(() => {
  stopPolling();
});
</script>

<style scoped lang="scss">
.upgrade-card {
  background-color: var(--el-bg-color);
  border-radius: 6px;
  border: 1px solid var(--el-border-color);
  transition: all 300ms;
  overflow: hidden;
  max-width: 900px;
  width: 100%;

  .card-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 15px;
    font-weight: bold;
    padding: 15px 20px 12px;
    border-bottom: 1px solid var(--el-border-color);

    .title-tag {
      font-weight: normal;
    }
  }

  .card-content {
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .setting-item {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 10px;
    font-weight: normal;

    > div:first-child {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    > div:last-child {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      font-weight: normal;
    }
  }

  .ver {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 14px;

    &.small {
      font-size: 13px;
      opacity: 0.75;
    }
  }

  .hint {
    opacity: 0.5;
    cursor: help;
  }

  .release-box {
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 6px;
    overflow: hidden;
  }

  .release-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    cursor: pointer;
    background-color: var(--el-fill-color-lighter);
    font-size: 13px;
    user-select: none;
  }

  .release-body {
    margin: 0;
    padding: 12px;
    max-height: 220px;
    overflow-y: auto;
    font-size: 13px;
    line-height: 1.7;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: inherit;
    color: var(--el-text-color-regular);
  }

  .alert {
    margin: 0;
  }

  .action-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 4px;
  }

  .repo-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    color: var(--el-text-color-secondary);

    .unset {
      color: var(--el-color-warning);
    }
  }

  .job-box {
    margin-top: 6px;
    padding: 12px;
    border-radius: 6px;
    background-color: var(--el-fill-color-lighter);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .job-head {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;

    .job-time {
      color: var(--el-text-color-secondary);
    }

    .job-link {
      margin-left: auto;
      color: var(--el-color-primary);
      text-decoration: none;

      &:hover {
        text-decoration: underline;
      }
    }
  }

  .steps {
    background: transparent;
  }

  .job-tip {
    font-size: 13px;
    color: var(--el-text-color-regular);
    line-height: 1.6;

    &.success {
      color: var(--el-color-success);
    }

    &.error {
      color: var(--el-color-danger);
      word-break: break-word;
    }
  }
}

.config-form {
  .form-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0 12px;
  }

  .form-tip {
    font-size: 12px;
    line-height: 1.6;
    color: var(--el-text-color-secondary);
    margin-top: 4px;
  }
}
</style>
