// HAND-WRITTEN, not produced by the pipeline. WHO_AM_I = register 0x75, reset value 0x68 (RM-MPU-6000A rev 4.0,
// PDF pages 8 and 46). Clone values 0x70 / 0x72 / 0x98 come from the team's GY-521 notes, not from that document.
#include "MPU6050.h"

bool MPU6050::begin(uint8_t address, TwoWire &wire) {
  _who = 0;
  _clone = false;
  _status = "no answer";
  wire.beginTransmission(address);
  wire.write(static_cast<uint8_t>(0x75));
  if (wire.endTransmission() != 0) return false;
  if (wire.requestFrom(address, static_cast<uint8_t>(1)) != 1) return false;
  _who = static_cast<uint8_t>(wire.read());
  _clone = _who == 0x70 || _who == 0x72 || _who == 0x98;
  if (_who != 0x68 && !_clone) {
    _status = "unknown device";
    return false;
  }
  if (!_dev.begin(wire, address)) return false;  // wakes the chip (it powers up asleep)
  _status = _clone ? "clone detected" : "ok";
  return true;
}

bool MPU6050::readAccel(float &x, float &y, float &z) {
  return _dev.read_acceleration_x(x) && _dev.read_acceleration_y(y) && _dev.read_acceleration_z(z);
}

bool MPU6050::readGyro(float &x, float &y, float &z) {
  return _dev.read_angular_velocity_x(x) && _dev.read_angular_velocity_y(y) && _dev.read_angular_velocity_z(z);
}

bool MPU6050::readTemperature(float &celsius) { return _dev.read_temperature(celsius); }
