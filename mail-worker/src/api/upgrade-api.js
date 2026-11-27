import app from '../hono/hono';
import result from '../model/result';
import BizError from '../error/biz-error';
import upgradeService from '../service/upgrade-service';

async function assertAdmin(c) {
	const user = c.get('user');
	if (!user || user.email !== c.env.admin) {
		throw new BizError('只有管理员可以操作系统升级', 403);
	}
	return user;
}

app.get('/upgrade/info', async (c) => {
	await assertAdmin(c);
	const refresh = c.req.query('refresh') === '1';
	const data = await upgradeService.info(c, refresh);
	return c.json(result.ok(data));
});

app.get('/upgrade/config', async (c) => {
	await assertAdmin(c);
	const data = await upgradeService.publicConfig(c);
	return c.json(result.ok(data));
});

app.put('/upgrade/config', async (c) => {
	await assertAdmin(c);
	const data = await upgradeService.saveConfig(c, await c.req.json());
	return c.json(result.ok(data));
});

app.post('/upgrade/run', async (c) => {
	await assertAdmin(c);
	const data = await upgradeService.run(c);
	return c.json(result.ok(data));
});

app.get('/upgrade/status', async (c) => {
	await assertAdmin(c);
	const data = await upgradeService.status(c);
	return c.json(result.ok(data));
});

app.delete('/upgrade/status', async (c) => {
	await assertAdmin(c);
	await upgradeService.resetJob(c);
	return c.json(result.ok());
});
