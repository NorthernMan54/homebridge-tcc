// Smoke test: load the plugin entry point against a real HAP implementation and a fake Homebridge API,
// then run the whole launch sequence against a local fake Honeywell server.
const EventEmitter = require('events');
const http = require('http');
const hap = require('hap-nodejs');
const { XMLParser } = require('fast-xml-parser');
const fixtures = require('../test/soapFixtures.js');

// Homebridge's PlatformAccessory is a HAP Accessory plus a persistent context
class PlatformAccessory extends hap.Accessory {
  constructor(displayName, uuid) {
    super(displayName, uuid);
    this.context = {};
  }
}

describe('plugin entry point', () => {
  let server;
  let url;
  let ui = { DisplayedUnits: 'C' };
  let status = 'Off';
  let changes = [];
  let holdChange; // when set, the next change waits for this promise

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        const action = String(req.headers.soapaction || '').split('/').pop();
        const reply = {
          AuthenticateUserLogin: fixtures.login,
          GetLocations: () => fixtures.locations(ui, status),
          ChangeThermostatUI: fixtures.changeResult,
          GetCommTaskState: fixtures.commTaskState,
          GetThermostat: () => fixtures.thermostat(ui, status)
        }[action];
        if (action === 'ChangeThermostatUI') {
          const sent = new XMLParser().parse(body)['soap:Envelope']['soap:Body'].ChangeThermostatUI;
          changes.push(sent);
          await holdChange;
          ui = { ...ui, SystemSwitchPosition: sent.systemSwitch, HeatSetpoint: sent.heatSetpoint };
        }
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

  const makeApi = () => {
    const registerPlatform = jest.fn();
    const registerPlatformAccessories = jest.fn();
    const api = Object.assign(new EventEmitter(), {
      hap,
      platformAccessory: PlatformAccessory,
      registerPlatform,
      registerPlatformAccessories,
      user: { storagePath: () => require('os').tmpdir() }
    });
    return { api, registerPlatform, registerPlatformAccessories };
  };

  test('loads, registers the platform, and creates accessories on launch', async () => {
    // do not leave the polling timer running
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockReturnValue(0);
    const { api, registerPlatform, registerPlatformAccessories } = makeApi();

    const init = require('./index.js');
    expect(typeof init).toBe('function');
    init(api);

    expect(registerPlatform).toHaveBeenCalledTimes(1);
    const [pluginName, platformName, Platform] = registerPlatform.mock.calls[0];
    expect(pluginName).toBe('homebridge-tcc');
    expect(platformName).toBe('tcc');

    const log = Object.assign(jest.fn(), { error: jest.fn() });
    const platform = new Platform(log, {
      platform: 'tcc', name: 'TCC', username: 'user@example.com', password: 'secret', refresh: 600, sensors: 'all', url
    }, api);
    expect(platform.username).toBe('user@example.com');
    expect(platform.refresh).toBe(600);
    expect(api.listenerCount('didFinishLaunching')).toBe(1);

    api.emit('didFinishLaunching');
    // thermostat accessory plus the outside sensors accessory
    await waitFor(() => registerPlatformAccessories.mock.calls.length >= 2);
    expect(log.error).not.toHaveBeenCalled();

    const accessories = registerPlatformAccessories.mock.calls.map((c) => c[2][0]);
    const thermostat = accessories.find((a) => a.displayName === 'Living Room');
    expect(thermostat).toBeDefined();
    const service = thermostat.getService(hap.Service.Thermostat);
    expect(service.getCharacteristic(hap.Characteristic.CurrentTemperature).value).toBe(21);
    const outside = accessories.find((a) => a.displayName === 'Outside Sensors');
    expect(outside.getService('Outside Temperature').getCharacteristic(hap.Characteristic.CurrentTemperature).value).toBe(0);
    expect(setIntervalSpy).toHaveBeenCalled();
    const poll = setIntervalSpy.mock.calls.find((c) => c[1] === 600 * 1000)[0];
    setIntervalSpy.mockRestore();

    // "Off" while an earlier change is still being sent gets a request of its own
    const { TargetTemperature, TargetHeatingCoolingState, CurrentHeatingCoolingState } = hap.Characteristic;
    const set = (type, value) => new Promise((resolve, reject) => {
      service.getCharacteristic(type).emit('set', value, (err) => (err ? reject(err) : resolve()));
    });
    let release;
    holdChange = new Promise((resolve) => { release = resolve; });
    const first = set(TargetTemperature, 22);
    await waitFor(() => changes.length === 1);
    const second = set(TargetHeatingCoolingState, 0);
    await new Promise((resolve) => setTimeout(resolve, 150)); // longer than the 100ms wait for more changes
    release();
    await Promise.all([first, second]);
    expect(changes.map((c) => c.systemSwitch)).toEqual([1, 2]);
    expect(changes[0].heatSetpoint).toBe(22);
    expect(service.getCharacteristic(TargetHeatingCoolingState).value).toBe(0);

    // changes that arrive together still share one request
    changes = [];
    await Promise.all([set(TargetHeatingCoolingState, 1), set(TargetTemperature, 23)]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ systemSwitch: 1, heatSetpoint: 23 });

    // an unknown mode or status is an error ("No Response") instead of "Off", and is logged once
    const mode = service.getCharacteristic(TargetHeatingCoolingState);
    const current = service.getCharacteristic(CurrentHeatingCoolingState);
    expect(mode.statusCode).toBe(0);
    ui = { ...ui, SystemSwitchPosition: 9 };
    status = 'Defrost';
    const logged = (text) => log.mock.calls.filter((c) => String(c[0]).includes(text)).length;
    poll();
    await waitFor(() => mode.statusCode !== 0 && current.statusCode !== 0);
    mode.updateValue(1);
    poll();
    await waitFor(() => mode.statusCode !== 0);
    expect(logged('Unknown SystemSwitchPosition "9"')).toBe(1);
    expect(logged('Unknown EquipmentStatus "Defrost"')).toBe(1);

    // and it recovers by itself
    ui = { ...ui, SystemSwitchPosition: 1 };
    status = 'Heating';
    poll();
    await waitFor(() => mode.statusCode === 0 && current.statusCode === 0);
    expect(current.value).toBe(1);
  });
});

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
