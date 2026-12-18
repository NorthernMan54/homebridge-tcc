// Smoke test: load the plugin entry point against a real HAP implementation and a fake Homebridge API,
// then run the whole launch sequence against a local fake Honeywell server.
const EventEmitter = require('events');
const http = require('http');
const hap = require('hap-nodejs');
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

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const action = String(req.headers.soapaction || '').split('/').pop();
        const reply = {
          AuthenticateUserLogin: fixtures.login,
          GetLocations: () => fixtures.locations({ DisplayedUnits: 'C' })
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
    setIntervalSpy.mockRestore();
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
