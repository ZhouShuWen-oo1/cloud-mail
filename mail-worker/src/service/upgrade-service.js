import BizError from '../error/biz-error';

/**
 * 系统在线升级服务
 *
 * 升级通道：GitHub 仓库 + Cloudflare Workers Builds（或仓库自带的 deploy-cloudflare.yml Actions）
 * 流程：合并上游最新代码 -> 触发仓库 Actions(wrangler deploy) -> 轮询构建状态
 *
 * 只需要一个 GitHub Token（repo + workflow 权限），不需要 Cloudflare Token
 */

// 上游仓库，一般不用改
export const UPSTREAM_REPO = 'maillab/cloud-mail';
// 打包进代码的版本号，升级后会以 KV 中记录的已应用版本为准
export const APP_VERSION = 'v3.6.0';
// 项目自带的部署工作流
export const DEFAULT_WORKFLOW = 'deploy-cloudflare.yml';
export const DEFAULT_BRANCH = 'main';
// 不填工作流时的模式：合并推送后由 Cloudflare Workers Builds 自动构建
export const BUILD_MODE_BUILDS = 'builds';

function isBuildsMode(cfg) {
	const wf = String((cfg && cfg.workflow) || '').trim().toLowerCase();
	return !wf || wf === BUILD_MODE_BUILDS || wf === 'workers-builds' || wf === 'none';
}

const KV_CONFIG = 'upgrade:config';
const KV_JOB = 'upgrade:job';
const KV_RELEASE = 'upgrade:release';
const KV_APPLIED = 'upgrade:applied';

const RELEASE_TTL = 60 * 10;

function secretOf(env) {
	return env.jwt_secret || env.NAME || 'cloud-mail-upgrade-secret';
}

function toB64(buf) {
	let binary = '';
	const bytes = new Uint8Array(buf);
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

function fromB64(str) {
	return Uint8Array.from(atob(str), (ch) => ch.charCodeAt(0));
}

async function aesKey(secret) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
	return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptText(plain, secret) {
	const key = await aesKey(secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
	return toB64(iv) + '.' + toB64(cipher);
}

async function decryptText(payload, secret) {
	const [ivPart, dataPart] = String(payload).split('.');
	if (!ivPart || !dataPart) {
		throw new BizError('Token 数据损坏，请重新保存配置', 400);
	}
	const key = await aesKey(secret);
	const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivPart) }, key, fromB64(dataPart));
	return new TextDecoder().decode(plain);
}

async function github(path, { method = 'GET', token, body } = {}) {
	const headers = {
		'Accept': 'application/vnd.github+json',
		'User-Agent': 'cloud-mail-upgrade',
		'X-GitHub-Api-Version': '2022-11-28'
	};
	if (token) {
		headers['Authorization'] = `Bearer ${token}`;
	}
	if (body) {
		headers['Content-Type'] = 'application/json';
	}

	const resp = await fetch(`https://api.github.com${path}`, {
		method,
		headers,
		body: body ? JSON.stringify(body) : undefined
	});

	const text = await resp.text();
	let data = null;
	if (text) {
		try {
			data = JSON.parse(text);
		} catch (e) {
			data = text;
		}
	}

	return { ok: resp.ok, status: resp.status, data, remaining: resp.headers.get('x-ratelimit-remaining') };
}

function ghMessage(resp) {
	const data = resp.data;
	if (data && data.message) {
		return `${data.message} (HTTP ${resp.status})`;
	}
	return `GitHub 请求失败 (HTTP ${resp.status})`;
}

function normalizeVersion(v) {
	return String(v || '').trim().replace(/^v/i, '');
}

function compareVersion(a, b) {
	const pa = normalizeVersion(a).split('.').map((n) => parseInt(n, 10) || 0);
	const pb = normalizeVersion(b).split('.').map((n) => parseInt(n, 10) || 0);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i++) {
		const x = pa[i] || 0;
		const y = pb[i] || 0;
		if (x > y) return 1;
		if (x < y) return -1;
	}
	return 0;
}

const upgradeService = {
	async currentVersion(c) {
		// APP_VERSION 打包在 Worker 里，部署成功后会自动变成新版本，
		// 因此它比 KV 里记录的「已应用版本」更可信，取两者中较新的一个。
		const applied = await c.env.kv.get(KV_APPLIED);
		if (applied && compareVersion(applied, APP_VERSION) > 0) {
			return applied;
		}
		return APP_VERSION;
	},

	async latestRelease(c, refresh) {
		if (!refresh) {
			const cache = await c.env.kv.get(KV_RELEASE, { type: 'json' });
			if (cache && cache.fetchedAt && Date.now() - cache.fetchedAt < RELEASE_TTL * 1000) {
				return cache;
			}
		}

		const resp = await github('/repos/' + UPSTREAM_REPO + '/releases/latest');
		if (!resp.ok) {
			const cache = await c.env.kv.get(KV_RELEASE, { type: 'json' });
			if (cache) {
				return { ...cache, stale: true };
			}
			throw new BizError('获取最新版本失败：' + ghMessage(resp), 502);
		}

		const data = resp.data || {};
		const release = {
			tag: data.tag_name || data.name || '',
			name: data.name || data.tag_name || '',
			body: data.body || '',
			htmlUrl: data.html_url || '',
			publishedAt: data.published_at || '',
			fetchedAt: Date.now(),
			stale: false
		};

		await c.env.kv.put(KV_RELEASE, JSON.stringify(release), { expirationTtl: 60 * 60 * 24 * 3 });
		return release;
	},

	async readConfig(c) {
		const cfg = await c.env.kv.get(KV_CONFIG, { type: 'json' });
		return cfg || {};
	},

	async publicConfig(c) {
		const cfg = await this.readConfig(c);
		return {
			owner: cfg.owner || '',
			repo: cfg.repo || '',
			branch: cfg.branch || DEFAULT_BRANCH,
			workflow: cfg.workflow || '',
			mode: isBuildsMode(cfg) ? BUILD_MODE_BUILDS : 'actions',
			tokenSet: !!cfg.token,
			configured: !!(cfg.owner && cfg.repo && cfg.token)
		};
	},

	async saveConfig(c, body) {
		const secret = secretOf(c.env);
		const old = await this.readConfig(c);

		const owner = String(body.owner || '').trim().replace(/^\/+|\/+$/g, '');
		const repo = String(body.repo || '').trim().replace(/^\/+|\/+$/g, '');
		const branch = String(body.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
		// 留空表示由 Cloudflare Workers Builds 自动构建（推送即部署）
		const workflow = String(body.workflow || '').trim();

		if (!owner || !repo) {
			throw new BizError('仓库所有者与仓库名不能为空', 400);
		}

		let token = old.token;
		if (body.clearToken) {
			token = null;
		}

		if (body.token) {
			const plain = String(body.token).trim();
			if (!/^(ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)/.test(plain)) {
				throw new BizError('Token 格式不正确，应以 ghp_ 或 github_pat_ 开头', 400);
			}
			token = await encryptText(plain, secret);
		}

		if (!token) {
			throw new BizError('请填写 GitHub Token', 400);
		}

		const cfg = { owner, repo, branch, workflow, token };
		await c.env.kv.put(KV_CONFIG, JSON.stringify(cfg));

		return this.publicConfig(c);
	},

	async tokenOf(c) {
		const cfg = await this.readConfig(c);
		if (!cfg.token) {
			throw new BizError('尚未配置 GitHub Token', 400);
		}
		return decryptText(cfg.token, secretOf(c.env));
	},

	async assertRepo(c, cfg, token) {
		const resp = await github(`/repos/${cfg.owner}/${cfg.repo}`, { token });
		if (!resp.ok) {
			throw new BizError('仓库校验失败：' + ghMessage(resp) + '，请检查 Token 权限与仓库名', 400);
		}
		const data = resp.data || {};
		if (data.permissions && data.permissions.push === false) {
			throw new BizError('Token 没有该仓库的写入权限，需要 Contents: Read and write', 400);
		}
		return data;
	},

	async info(c, refresh) {
		const [current, cfg] = await Promise.all([this.currentVersion(c), this.publicConfig(c)]);

		let release = null;
		let error = null;
		try {
			release = await this.latestRelease(c, refresh);
		} catch (e) {
			error = e.message;
		}

		const latest = release ? release.tag : '';
		const hasUpdate = !!(latest && compareVersion(latest, current) > 0);

		return {
			currentVersion: current,
			latestVersion: latest,
			hasUpdate,
			release,
			error,
			upstream: UPSTREAM_REPO,
			config: cfg
		};
	},

	async job(c) {
		return (await c.env.kv.get(KV_JOB, { type: 'json' })) || null;
	},

	async setJob(c, job) {
		await c.env.kv.put(KV_JOB, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 });
		return job;
	},

	async run(c) {
		const cfg = await this.readConfig(c);
		if (!cfg.owner || !cfg.repo || !cfg.token) {
			throw new BizError('请先在升级配置中填写 GitHub 仓库与 Token', 400);
		}

		const token = await this.tokenOf(c);
		const repoInfo = await this.assertRepo(c, cfg, token);
		const release = await this.latestRelease(c, true);
		const tag = release ? release.tag : '';

		const job = {
			status: 'running',
			step: 'sync',
			tag,
			from: await this.currentVersion(c),
			repo: `${cfg.owner}/${cfg.repo}`,
			startedAt: new Date().toISOString(),
			messages: []
		};
		await this.setJob(c, job);

		// 1. 同步上游代码
		const mergeResp = await github(`/repos/${cfg.owner}/${cfg.repo}/merge-upstream`, {
			method: 'POST',
			token,
			body: { branch: cfg.branch }
		});

		if (!mergeResp.ok) {
			const msg = ghMessage(mergeResp);
			let hint = '';
			if (mergeResp.status === 409) {
				hint = '仓库存在冲突改动，需要手动合并后再升级';
			} else if (mergeResp.status === 404 || mergeResp.status === 422) {
				hint = '该仓库不是从上游 fork 出来的，或分支名不正确';
			}
			await this.setJob(c, {
				...job,
				status: 'failed',
				step: 'sync',
				error: msg + (hint ? '：' + hint : ''),
				finishedAt: new Date().toISOString()
			});
			throw new BizError('同步上游代码失败：' + msg + (hint ? '，' + hint : ''), 400);
		}

		const mergeData = mergeResp.data || {};
		const upToDate = mergeData.message && /already up to date/i.test(mergeData.message);

		// 合并之后的 HEAD，用来核对是否真的落在目标版本上
		let headSha = '';
		const headResp = await github(`/repos/${cfg.owner}/${cfg.repo}/commits/${cfg.branch}`, { token });
		if (headResp.ok && headResp.data) {
			headSha = headResp.data.sha || '';
		}

		// 2. 触发构建部署
		job.step = 'dispatch';
		job.headSha = headSha;
		job.upToDate = !!upToDate;
		job.mode = isBuildsMode(cfg) ? BUILD_MODE_BUILDS : 'actions';
		await this.setJob(c, job);

		// 推送即部署模式：Cloudflare Workers Builds 会自己构建这次合并提交
		if (job.mode === BUILD_MODE_BUILDS) {
			if (upToDate) {
				job.status = 'success';
				job.step = 'done';
				job.finishedAt = new Date().toISOString();
				job.messages.push('上游代码已是最新，无需升级');
				if (tag) {
					await c.env.kv.put(KV_APPLIED, tag);
				}
				await this.setJob(c, job);
				return job;
			}

			job.status = 'building';
			job.step = 'build';
			job.dispatchedAt = new Date().toISOString();
			await this.setJob(c, job);
			return this.refreshBuilds(c, job, cfg, token);
		}

		const dispatchResp = await github(
			`/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`,
			{ method: 'POST', token, body: { ref: cfg.branch } }
		);

		if (!dispatchResp.ok) {
			await this.setJob(c, {
				...job,
				status: 'failed',
				step: 'dispatch',
				error: ghMessage(dispatchResp),
				finishedAt: new Date().toISOString()
			});
			throw new BizError(
				'代码已同步，但触发构建失败：' + ghMessage(dispatchResp) +
				'。请确认仓库存在 .github/workflows/' + cfg.workflow + '，且 Token 具备 Actions 权限',
				400
			);
		}

		// 3. 记录构建 run
		job.status = 'building';
		job.step = 'build';
		job.dispatchedAt = new Date().toISOString();
		await this.setJob(c, job);

		const run = await this.findRun(c, cfg, token);
		if (run) {
			job.runId = run.id;
			job.runUrl = run.html_url;
			job.runStatus = run.status;
		}

		if (upToDate && !run) {
			job.messages.push('上游代码已是最新，本次仅重新触发构建');
		}

		await this.setJob(c, job);

		// 目标版本先记下，等构建成功后再正式落为当前版本
		return job;
	},

	/**
	 * 读取 Cloudflare Workers Builds 回写到 GitHub 的 check run，
	 * 判断本次推送的构建结果。
	 */
	async refreshBuilds(c, job, cfg, token) {
		if (!job.headSha) {
			return job;
		}

		// 读不到 check run 时（新版 fine-grained token 已不再提供 Checks 权限），
		// 退化为「线上运行版本」判定，避免一直停在构建中。
		if (job.checksDenied) {
			return this.verifyByVersion(c, job);
		}

		const resp = await github(
			`/repos/${cfg.owner}/${cfg.repo}/commits/${job.headSha}/check-runs?per_page=50`,
			{ token }
		);
		if (!resp.ok || !resp.data || !Array.isArray(resp.data.check_runs)) {
			if (resp.status === 401 || resp.status === 403) {
				job.checksDenied = true;
				return this.verifyByVersion(c, job);
			}
			return job;
		}

		const run = resp.data.check_runs.find((r) =>
			(r.app && r.app.slug === 'cloudflare-workers-and-pages') ||
			/^workers builds/i.test(r.name || '')
		);

		if (!run) {
			// 万一 check run 还没登记但代码其实已经上线，这里也能及时判定成功
			const current = await this.currentVersion(c);
			if (job.tag && compareVersion(current, job.tag) >= 0) {
				return this.markSuccess(c, job, 'version');
			}

			// 构建任务还没登记，超过 10 分钟仍没有就给出明确提示，避免一直转圈
			const waited = job.dispatchedAt ? Date.now() - new Date(job.dispatchedAt).getTime() : 0;
			if (waited > 10 * 60 * 1000) {
				job.status = 'failed';
				job.step = 'build';
				job.error = 'Cloudflare 未收到本次推送的构建任务，请确认 Workers 已连接该仓库（Workers & Pages → 项目 → 设置 → 构建）';
				job.finishedAt = new Date().toISOString();
				await this.setJob(c, job);
			}
			return job;
		}

		job.runId = run.id;
		job.runUrl = run.details_url || run.html_url || '';
		job.runStatus = run.status;
		job.runConclusion = run.conclusion;

		if (run.status !== 'completed') {
			job.status = 'building';
			job.step = 'build';
			return job;
		}

		if (run.conclusion === 'success') {
			return this.markSuccess(c, job, 'check');
		} else if (run.conclusion === 'skipped' || run.conclusion === 'neutral') {
			job.status = 'failed';
			job.step = 'build';
			job.error = 'Cloudflare 跳过了本次构建，请到部署页查看原因';
			job.finishedAt = run.completed_at || new Date().toISOString();
		} else {
			job.status = 'failed';
			job.step = 'build';
			job.error = 'Cloudflare 构建失败（' + (run.conclusion || 'unknown') + '），点「查看构建日志」看原因';
			job.finishedAt = run.completed_at || new Date().toISOString();
		}

		await this.setJob(c, job);
		return job;
	},

	/** 标记升级成功，并记下已应用版本 */
	async markSuccess(c, job, via) {
		job.status = 'success';
		job.step = 'done';
		job.verifiedBy = via || 'check';
		job.finishedAt = job.finishedAt || new Date().toISOString();
		if (job.tag) {
			await c.env.kv.put(KV_APPLIED, job.tag);
		}
		await this.setJob(c, job);
		return job;
	},

	/**
	 * 版本兜底：部署成功后 Worker 会以新版本运行（APP_VERSION 编译在包里），
	 * 用这一点确认升级结果，不依赖 Checks 权限。
	 */
	async verifyByVersion(c, job) {
		const current = await this.currentVersion(c);

		if (job.tag && compareVersion(current, job.tag) >= 0) {
			return this.markSuccess(c, job, 'version');
		}

		const waited = job.dispatchedAt ? Date.now() - new Date(job.dispatchedAt).getTime() : 0;
		if (waited > 12 * 60 * 1000) {
			job.status = 'failed';
			job.step = 'build';
			job.error = `无法自动确认构建结果（当前运行版本仍是 ${current}）。请到 Cloudflare 部署页查看；若已部署成功，刷新本页即可看到新版本。`;
			job.finishedAt = new Date().toISOString();
			await this.setJob(c, job);
			return job;
		}

		job.status = 'building';
		job.step = 'build';
		job.note = '当前 Token 没有读取构建状态的权限，正在等待新版本上线后自动确认…';
		await this.setJob(c, job);
		return job;
	},

	async findRun(c, cfg, token) {
		const resp = await github(
			`/repos/${cfg.owner}/${cfg.repo}/actions/runs?branch=${encodeURIComponent(cfg.branch)}&per_page=5`,
			{ token }
		);
		if (!resp.ok || !resp.data || !Array.isArray(resp.data.workflow_runs)) {
			return null;
		}
		const runs = resp.data.workflow_runs;
		const mine = runs.find((r) => r.path && r.path.includes(cfg.workflow)) || runs[0];
		return mine || null;
	},

	async status(c) {
		const job = await this.job(c);
		if (!job) {
			return null;
		}

		// 已经结束的任务不再重复查询
		if (job.status === 'success' || job.status === 'failed') {
			return job;
		}

		let cfg = null;
		let token = '';
		try {
			cfg = await this.readConfig(c);
			if (cfg.token) {
				token = await decryptText(cfg.token, secretOf(c.env));
			}
		} catch (e) {
			// 配置读不出来时保持原状态
		}

		if (!cfg || !token) {
			return job;
		}

		// 推送即部署模式：查 Cloudflare 回写的 check run
		if (job.mode === BUILD_MODE_BUILDS) {
			return this.refreshBuilds(c, job, cfg, token);
		}

		const run = await this.findRun(c, cfg, token);
		if (!run) {
			return job;
		}

		const prevRunStatus = job.runStatus;
		const prevStatus = job.status;

		job.runId = run.id;
		job.runUrl = run.html_url;
		job.runStatus = run.status;
		job.runConclusion = run.conclusion;

		if (run.status === 'completed') {
			if (run.conclusion === 'success') {
				job.status = 'success';
				job.step = 'done';
				job.finishedAt = run.updated_at || new Date().toISOString();
				if (job.tag) {
					await c.env.kv.put(KV_APPLIED, job.tag);
				}
			} else {
				job.status = 'failed';
				job.step = 'build';
				job.error = '构建失败（' + (run.conclusion || 'unknown') + '），请查看 Actions 日志';
				job.finishedAt = run.updated_at || new Date().toISOString();
			}
		} else {
			job.status = 'building';
			job.step = 'build';
		}

		// 状态没变化就不重复写 KV，省配额
		const changed = prevRunStatus !== job.runStatus || prevStatus !== job.status;
		if (changed) {
			await this.setJob(c, job);
		}

		return job;
	},

	async resetJob(c) {
		await c.env.kv.delete(KV_JOB);
		return true;
	}
};

export default upgradeService;
