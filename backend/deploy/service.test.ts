import { describe, expect, test } from 'bun:test';
import { launchdPlist, systemdUnit } from './service';
import { FATAL_EXIT_CODE } from '$shared/utils/supervisor-protocol';

const account = { name: 'clopen', home: '/home/clopen', uid: 1001 };

describe('the systemd unit', () => {
	test('a system service runs as the given user, with the settings it was installed with', () => {
		const unit = systemdUnit(account, { CLOPEN_TUNNEL: '1', CLOPEN_PORT: '9141' }, true);
		expect(unit).toContain('User=clopen');
		expect(unit).toContain('WorkingDirectory=/home/clopen');
		expect(unit).toContain('Environment="HOME=/home/clopen"');
		expect(unit).toContain('Environment="CLOPEN_TUNNEL=1"');
		expect(unit).toContain('WantedBy=multi-user.target');
		expect(unit).toMatch(/^ExecStart=".+" ".+bin\/clopen\.ts"$/m);
	});

	test('a configuration that cannot start is not restarted forever', () => {
		expect(systemdUnit(account, {}, true)).toContain(`RestartPreventExitStatus=${FATAL_EXIT_CODE}`);
	});

	test("a user's own service has no User= and starts with their session", () => {
		const unit = systemdUnit(account, {}, false);
		expect(unit).not.toContain('User=');
		expect(unit).toContain('WantedBy=default.target');
	});

	test('values with quotes and spaces stay one argument', () => {
		const unit = systemdUnit({ ...account, home: '/home/my "user"' }, {}, true);
		expect(unit).toContain('Environment="HOME=/home/my \\"user\\""');
	});
});

describe('the launchd agent', () => {
	test('escapes what XML would misread', () => {
		const plist = launchdPlist({ ...account, home: '/Users/a&b' }, {});
		expect(plist).toContain('<string>/Users/a&amp;b</string>');
		expect(plist).toContain('<key>SuccessfulExit</key>');
	});
});
