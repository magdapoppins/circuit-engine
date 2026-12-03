#include "DeviceX.h"

namespace {
// From the datasheet facts: time needed after power is applied.
const unsigned long POWER_UP_MS = 40;
// Registers are 8 bits wide.
const uint8_t REGISTER_BYTES = 1;
}

DeviceX::DeviceX() : _wire(nullptr), _address(0x6B) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  _wire = nullptr;

  // Wait out the power-up time (rounded up plus 1 ms) before the first access.
  delay(POWER_UP_MS + 1);

  wire.beginTransmission(address);
  if (wire.endTransmission() != 0) {
    return false;
  }

  // The device has no start-up writes.
  _wire = &wire;
  _address = address;
  return true;
}

bool DeviceX::readRegister(uint8_t reg, uint16_t &value) {
  if (_wire == nullptr) {
    return false;
  }

  _wire->beginTransmission(_address);
  if (_wire->write(reg) != 1) {
    _wire->endTransmission();
    return false;
  }
  if (_wire->endTransmission() != 0) {
    return false;
  }

  const uint8_t received = _wire->requestFrom(_address, REGISTER_BYTES);
  if (received != REGISTER_BYTES || _wire->available() < REGISTER_BYTES) {
    // Discard anything that did arrive.
    for (uint8_t i = 0; i < received && _wire->available() > 0; ++i) {
      _wire->read();
    }
    return false;
  }

  const int data = _wire->read();
  if (data < 0) {
    return false;
  }

  value = static_cast<uint16_t>(data & 0xFF);
  return true;
}
