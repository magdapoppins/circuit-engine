#include "DeviceX.h"

namespace {

const uint8_t REG_CTRL_REG2 = 0x11;
const uint8_t REG_PRESSURE_OUT = 0x28;
const uint8_t REG_TEMP_OUT = 0x2B;

// CTRL_REG2 reset value (0x00) with ONESHOT (bit 0) set.
// FS_MODE (bit 6) stays 0: mode 1, full scale up to 1260 hPa.
const uint8_t CTRL_REG2_ONESHOT = 0x01;

const unsigned long POWER_UP_WAIT_MS = 10 + 1;
const unsigned long CONVERSION_WAIT_MS = 1000 + 1;

const double PRESSURE_COUNTS_PER_HPA = 2700.0;
const double TEMPERATURE_COUNTS_PER_DEGC = 100.0;

}  // namespace

DeviceX::DeviceX() : _wire(nullptr), _address(0x5C) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  _wire = nullptr;

  delay(POWER_UP_WAIT_MS);

  wire.beginTransmission(address);
  if (wire.endTransmission() != 0) {
    return false;
  }

  _wire = &wire;
  _address = address;
  return true;
}

bool DeviceX::read_pressure(float &value) {
  int32_t raw = 0;
  if (!measure(REG_PRESSURE_OUT, 3, raw)) {
    return false;
  }
  value = static_cast<float>(raw / PRESSURE_COUNTS_PER_HPA);
  return true;
}

bool DeviceX::read_temperature(float &value) {
  int32_t raw = 0;
  if (!measure(REG_TEMP_OUT, 2, raw)) {
    return false;
  }
  value = static_cast<float>(raw / TEMPERATURE_COUNTS_PER_DEGC);
  return true;
}

bool DeviceX::writeRegister(uint8_t reg, uint8_t data) {
  _wire->beginTransmission(_address);
  if (_wire->write(reg) != 1 || _wire->write(data) != 1) {
    _wire->endTransmission();
    return false;
  }
  return _wire->endTransmission() == 0;
}

bool DeviceX::readRegisters(uint8_t reg, uint8_t *buffer, uint8_t count) {
  _wire->beginTransmission(_address);
  if (_wire->write(reg) != 1) {
    _wire->endTransmission();
    return false;
  }
  if (_wire->endTransmission() != 0) {
    return false;
  }

  if (_wire->requestFrom(_address, count) != count) {
    return false;
  }

  for (uint8_t i = 0; i < count; ++i) {
    if (_wire->available() <= 0) {
      return false;
    }
    buffer[i] = static_cast<uint8_t>(_wire->read());
  }
  return true;
}

// Triggers a one-shot acquisition, waits, and reads a signed word of 2 or 3
// bytes starting at reg. The first byte received is the most significant one.
bool DeviceX::measure(uint8_t reg, uint8_t count, int32_t &raw) {
  if (_wire == nullptr) {
    return false;
  }

  if (!writeRegister(REG_CTRL_REG2, CTRL_REG2_ONESHOT)) {
    return false;
  }
  delay(CONVERSION_WAIT_MS);

  uint8_t buffer[3] = {0, 0, 0};
  if (!readRegisters(reg, buffer, count)) {
    return false;
  }

  uint32_t word = 0;
  for (uint8_t i = 0; i < count; ++i) {
    word = (word << 8) | buffer[i];
  }

  // Sign-extend from the top bit of the word.
  const uint32_t signBit = static_cast<uint32_t>(1) << (8 * count - 1);
  raw = static_cast<int32_t>(word ^ signBit) - static_cast<int32_t>(signBit);
  return true;
}

