// Exercises the real request path (easy-soap-request -> axios) against a local HTTP server
const http = require('http');
const process = require('process');
const util = require('util');
const { XMLParser } = require('fast-xml-parser');
const { tcc } = require('./tcc.js');
const fixtures = require('../../test/soapFixtures.js');

describe('tcc over HTTP', () => {
  let server;
  let url;
  let requests;
  let ui; // thermostat UI overrides served by the fake Honeywell

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const action = String(req.headers.soapaction || '').split('/').pop();
        requests.push({ action, body });
        const reply = {
          AuthenticateUserLogin: () => fixtures.login(),
          GetLocations: () => fixtures.locations(ui),
          ChangeThermostatUI: () => fixtures.changeResult(),
          GetCommTaskState: () => fixtures.commTaskState(),
          GetThermostat: () => fixtures.thermostat(ui)
        }[action];
        res.writeHead(reply ? 200 : 500, { 'Content-Type': 'text/xml' });
        res.end(reply ? reply() : 'unexpected');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/ws/MobileV2.asmx`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    requests = [];
    ui = {};
  });

  const makeTcc = () => new tcc({ username: 'u', password: 'p', refresh: 600, usePermanentHolds: false, url });

  const changeBody = () => {
    const r = requests.find((q) => q.action === 'ChangeThermostatUI');
    expect(r).toBeDefined();
    return new XMLParser().parse(r.body)['soap:Envelope']['soap:Body'].ChangeThermostatUI;
  };

  test('polls thermostats, keeping a 0 degree outdoor temperature', async () => {
    const devices = await makeTcc().pollThermostat();
    expect(requests.map((r) => r.action)).toEqual(['AuthenticateUserLogin', 'GetLocations']);
    const hb = devices.hb['123'];
    expect(hb.Name).toBe('Living Room');
    expect(hb.CurrentTemperature).toBe(21);
    expect(hb.OutsideTemperature).toBe(0);
    expect(hb.OutsideHumidity).toBe(50);
    expect(hb.HeatingThresholdTemperature).toBe(20);
    expect(hb.CoolingThresholdTemperature).toBe(25);
    expect(hb.TargetHeatingCoolingState).toBe(1);
  });

  test('changing only the target temperature sends the new heat setpoint and the current cool setpoint', async () => {
    const t = makeTcc();
    await t.pollThermostat();
    const result = await t.ChangeThermostat({ ThermostatID: 123, TargetTemperature: 22 });
    expect(result.Name).toBe('Living Room');
    expect(requests.map((r) => r.action)).toEqual(['AuthenticateUserLogin', 'GetLocations', 'GetLocations', 'ChangeThermostatUI', 'GetCommTaskState', 'GetThermostat']);
    const body = changeBody();
    expect(body.sessionID).toBe('session-1');
    expect(body.heatSetpoint).toBe(22);
    expect(body.coolSetpoint).toBe(25);
    expect(requests.find((r) => r.action === 'ChangeThermostatUI').body).not.toMatch(/NaN|undefined/);
  });

  test('changing only the temperature keeps a mode that was set on the wall after the last poll', async () => {
    const t = makeTcc();
    await t.pollThermostat();
    ui = { SystemSwitchPosition: 2 };
    await t.ChangeThermostat({ ThermostatID: 123, TargetTemperature: 22 });
    expect(changeBody().systemSwitch).toBe(2);
  });

  test('changing only the heating threshold in auto mode never sends NaN (Fahrenheit)', async () => {
    ui = { DisplayedUnits: 'F', DispTemperature: 70, HeatSetpoint: 68, CoolSetpoint: 77, SystemSwitchPosition: 4, OutdoorTemp: 32 };
    const t = makeTcc();
    const devices = await t.pollThermostat();
    expect(parseFloat(devices.hb['123'].OutsideTemperature)).toBe(0);
    await t.ChangeThermostat({ ThermostatID: 123, HeatingThresholdTemperature: 20 });
    const body = changeBody();
    expect(body.systemSwitch).toBe(4);
    expect(body.heatSetpoint).toBe(68);
    expect(body.coolSetpoint).toBe(77);
    expect(requests.find((r) => r.action === 'ChangeThermostatUI').body).not.toMatch(/NaN|undefined/);
  });

  test('only the cooling threshold in auto mode leaves the heat setpoint alone', async () => {
    ui = { SystemSwitchPosition: 5 };
    const t = makeTcc();
    await t.pollThermostat();
    await t.ChangeThermostat({ ThermostatID: 123, CoolingThresholdTemperature: 26 });
    const body = changeBody();
    expect(body.heatSetpoint).toBe(20);
    expect(body.coolSetpoint).toBe(26);
  });
});

describe('secrets stay out of the log', () => {
  const username = 'secret-user';
  const password = 'secret-password';
  let written;

  beforeEach(() => {
    written = '';
    const record = (...args) => { written += util.format(...args) + '\n'; };
    jest.spyOn(console, 'error').mockImplementation(record);
    jest.spyOn(process.stderr, 'write').mockImplementation((text) => { written += text; return true; });
  });

  afterEach(() => jest.restoreAllMocks());

  // Nothing listens on this port, so every request fails, as it does without a network
  const offlineTcc = (options) => new tcc({ username, password, url: 'http://127.0.0.1:1/', ...options });

  test('a failed login does not expose the username or password', async () => {
    const err = await offlineTcc().pollThermostat().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('ECONNREFUSED');
    expect(util.format(err) + written).not.toMatch(/secret-/);
  });

  test('a failed poll does not expose the session ID', async () => {
    const t = offlineTcc();
    t.sessionID = 'secret-session';
    const err = await t.pollThermostat().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(written).toContain('GetLocations Error');
    expect(util.format(err) + written).not.toMatch(/secret-/);
  });

  test('debug output of a failed change hides the session ID', async () => {
    const t = offlineTcc({ debug: true });
    t.sessionID = 'secret-session';
    t.thermostats = { hb: { 123: { ThermostatID: 123, device: { UI: { SystemSwitchPosition: 1 } } } } };
    const err = await t._UpdateThermostat({ ThermostatID: 123, TargetTemperature: 22 }, true).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('ECONNREFUSED');
    expect(written).toContain('[hidden]');
    expect(util.format(err) + written).not.toMatch(/secret-/);
  });
});
