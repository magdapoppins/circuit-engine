#include "DeviceX.h"

namespace {
// Power-up time is 2 ms; 1 ms of margin is added.
const unsigned long POWER_UP_DELAY_MS = 3;
// Registers are 8 bits wide.
const uint8_t REGISTER_BYTES = 1;
}

DeviceX::DeviceX() : _wire(nullptr), _address(0x41) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = nullptr;
    _address = address;

    delay(POWER_UP_DELAY_MS);

    wire.beginTransmission(address);
    if (wire.endTransmission() != 0) {
        return false;
    }

    // The specification defines no start-up writes.
    _wire = &wire;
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

    if (_wire->requestFrom(_address, REGISTER_BYTES) != REGISTER_BYTES) {
        return false;
    }
    if (_wire->available() < REGISTER_BYTES) {
        return false;
    }

    const int data = _wire->read();
    if (data < 0) {
        return false;
    }

    value = static_cast<uint16_t>(data & 0xFF);
    return true;
}
