// Minimal but valid Honeywell TCC SOAP responses used by the tests
const { XMLBuilder } = require('fast-xml-parser');

const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@', format: false });

function envelope(body) {
  return '<?xml version="1.0" encoding="utf-8"?>' + builder.build({
    'soap:Envelope': {
      '@xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/',
      'soap:Body': body
    }
  });
}

function thermostatInfo(overrides = {}) {
  const ui = Object.assign({
    DisplayedUnits: 'C',
    DispTemperature: 21,
    HeatSetpoint: 20,
    CoolSetpoint: 25,
    SystemSwitchPosition: 1,
    OutdoorTemp: 0,
    OutdoorHumidity: 50,
    IndoorHumidity: 45,
    HeatLowerSetptLimit: 5,
    HeatUpperSetptLimit: 30,
    CoolLowerSetptLimit: 15,
    CoolUpperSetptLimit: 32,
    CanSetSwitchOff: true,
    CanSetSwitchHeat: true,
    CanSetSwitchCool: true,
    CanSetSwitchAuto: true,
    HeatNextPeriod: 18,
    CoolNextPeriod: 26
  }, overrides);
  return {
    ThermostatID: 123,
    UserDefinedDeviceName: 'Living Room',
    ModelTypeName: 'T6',
    EquipmentStatus: 'Off',
    UI: ui
  };
}

const login = () => envelope({
  AuthenticateUserLoginResponse: { AuthenticateUserLoginResult: { Result: 'Success', SessionID: 'session-1' } }
});

const locations = (ui) => envelope({
  GetLocationsResponse: {
    GetLocationsResult: {
      Result: 'Success',
      Locations: { LocationInfo: { LocationID: 1, Thermostats: { ThermostatInfo: thermostatInfo(ui) } } }
    }
  }
});

const changeResult = () => envelope({
  ChangeThermostatUIResponse: { ChangeThermostatUIResult: { Result: 'Success', CommTaskID: 77 } }
});

const commTaskState = () => envelope({
  GetCommTaskStateResponse: { GetCommTaskStateResult: { Result: 'Success' } }
});

const thermostat = (ui) => envelope({
  GetThermostatResponse: { GetThermostatResult: { Result: 'Success', Thermostat: thermostatInfo(ui) } }
});

module.exports = { login, locations, changeResult, commTaskState, thermostat };
