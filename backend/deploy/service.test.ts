import { describe, expect, test } from 'bun:test';
import { LAUNCHD_RESTARTS_ON_FAILURE, btmDisallowed, launchdPlist, startupApprovedDisabled, systemdRestartsMain, systemdUnit, windowsScriptArguments, windowsServiceScript } from './service';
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

describe('whether systemd starts the launcher again after it exits', () => {
	const show = (lines: string[]) => `${lines.join('\n')}\n`;

	test('yes, for the main process of a unit that restarts on failure', () => {
		expect(systemdRestartsMain(show(['MainPID=4242', 'Restart=on-failure', `RestartPreventExitStatus=${FATAL_EXIT_CODE}`]), 4242, 77)).toBe(true);
		expect(systemdRestartsMain(show(['MainPID=4242', 'Restart=always', 'RestartPreventExitStatus=']), 4242, 77)).toBe(true);
	});

	test('no, when the launcher is not the main process — a terminal under a desktop unit', () => {
		expect(systemdRestartsMain(show(['MainPID=0', 'Restart=on-failure', 'RestartPreventExitStatus=']), 4242, 77)).toBe(false);
		expect(systemdRestartsMain(show(['MainPID=1717', 'Restart=on-failure', 'RestartPreventExitStatus=']), 4242, 77)).toBe(false);
	});

	test('no, when the unit does not restart, or not on that code', () => {
		expect(systemdRestartsMain(show(['MainPID=4242', 'Restart=no', 'RestartPreventExitStatus=']), 4242, 77)).toBe(false);
		expect(systemdRestartsMain(show(['MainPID=4242', 'Restart=on-abnormal', 'RestartPreventExitStatus=']), 4242, 77)).toBe(false);
		expect(systemdRestartsMain(show(['MainPID=4242', 'Restart=on-failure', 'RestartPreventExitStatus=77 78']), 4242, 77)).toBe(false);
	});

	test('the unit Clopen writes is one it restarts', () => {
		// The unit's own words, as systemctl show reports them for it.
		const unit = systemdUnit(account, {}, true);
		const value = (key: string) => unit.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1] ?? '';
		expect(systemdRestartsMain(show(['MainPID=4242', `Restart=${value('Restart')}`, `RestartPreventExitStatus=${value('RestartPreventExitStatus')}`]), 4242, 77)).toBe(true);
	});
});

describe('the launchd agent', () => {
	test('escapes what XML would misread', () => {
		const plist = launchdPlist({ ...account, home: '/Users/a&b' }, {});
		expect(plist).toContain('<string>/Users/a&amp;b</string>');
		expect(plist).toContain('<key>SuccessfulExit</key>');
		// What tells a restart onto an update that launchd will start Clopen again.
		expect(plist).toMatch(LAUNCHD_RESTARTS_ON_FAILURE);
	});
});

/** Two users' records, as `sfltool dumpbtm` prints them; Clopen's agent turned off for 501 only. */
function btmDump(disposition501: string): string {
	const record = (n: number, identifier: string, disposition: string) => [
		` #${n}:`,
		'                 UUID: 6ACA3391-E5FA-4044-9E7D-E6F78BAF2E17',
		'                 Name: bun',
		'       Developer Name: Jarred Sumner',
		'                 Type: legacy agent (0x10008)',
		`          Disposition: [${disposition}] (0x9)`,
		`           Identifier: ${identifier}`,
		''
	].join('\n');
	return [
		'========================',
		' Records for UID 0 : FFFFEEEE-DDDD-CCCC-BBBB-AAAA00000000',
		'========================',
		record(1, '8.dev.myrialabs.clopen', 'enabled, allowed, notified'),
		'========================',
		' Records for UID 501 : 58725488-446D-4187-A3FF-5558F1DC82F3',
		'========================',
		record(1, '8.dev.myrialabs.clopen-other', 'enabled, allowed, not notified'),
		record(2, '8.dev.myrialabs.clopen', disposition501)
	].join('\n');
}

describe('macOS Background Items', () => {
	test("reads this user's switch for Clopen's agent, not another user's or a look-alike", () => {
		expect(btmDisallowed(btmDump('enabled, disallowed, notified'), 501)).toBe(true);
		expect(btmDisallowed(btmDump('enabled, allowed, notified'), 501)).toBe(false);
	});

	test('cannot tell when the agent is not listed for this user', () => {
		expect(btmDisallowed(btmDump('enabled, disallowed, notified'), 502)).toBeNull();
		expect(btmDisallowed('', 501)).toBeNull();
	});
});

describe('the Windows startup entry', () => {
	test('a startup app turned off in Settings has an odd first byte', () => {
		const query = (bytes: string) => `\r\nHKEY_CURRENT_USER\\...\\StartupFolder\r\n    Clopen.lnk    REG_BINARY    ${bytes}\r\n`;
		expect(startupApprovedDisabled(query('030000000A1B2C3D4E5F6071'))).toBe(true);
		expect(startupApprovedDisabled(query('020000000000000000000000'))).toBe(false);
		expect(startupApprovedDisabled(query('060000000000000000000000'))).toBe(false);
		expect(startupApprovedDisabled('ERROR: The system was unable to find the specified registry key or value.')).toBe(false);
	});

	test('the script starts the launcher hidden, marked as the service, with its settings', () => {
		const script = windowsServiceScript(
			{ name: 'me', home: "C:\\Users\\O'Neil", uid: 0 },
			{ CLOPEN_PORT: '9200' },
			'C:\\Users\\O\'Neil\\.bun\\bin\\bun.exe',
			'C:\\Program Files\\clopen\\bin\\clopen.ts'
		);
		expect(script).toContain("$env:CLOPEN_SERVICE = '1'");
		expect(script).toContain("$env:CLOPEN_PORT = '9200'");
		expect(script).toContain("-FilePath 'C:\\Users\\O''Neil\\.bun\\bin\\bun.exe'");
		expect(script).toContain(`-ArgumentList '"C:\\Program Files\\clopen\\bin\\clopen.ts"'`);
		expect(script).toContain('-WindowStyle Hidden');
	});

	test('the shortcut runs the script without a window, its path quoted', () => {
		expect(windowsScriptArguments('C:\\Users\\me\\AppData\\Local\\Clopen\\service.ps1'))
			.toBe('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\\Users\\me\\AppData\\Local\\Clopen\\service.ps1"');
	});
});
