#include "DeviceX.h"

namespace {

const uint8_t REG_ALS_CONF_0 = 0x00;
const uint8_t ALS_CONF_0_RESET = 0x01;
const uint8_t ALS_ON_0_MASK = 0x01;
const uint8_t ALS_ON_0_ENABLE = 0x00;

// Conversion time is 3.125 ms: rounded up to 4 ms, plus 1 ms.
const unsigned long CONVERSION_DELAY_MS = 5;

}  // namespace

DeviceX::DeviceX() : _wire(nullptr), _address(0x29) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = nullptr;
    _address = address;

    wire.beginTransmission(address);
    if (wire.endTransmission() != 0) {
        return false;
    }

    _wire = &wire;

    // Reset value of ALS_CONF_0 with the ALS_ON_0 bit cleared (sensor on).
    const uint8_t config = static_cast<uint8_t>(
        (ALS_CONF_0_RESET & static_cast<uint8_t>(~ALS_ON_0_MASK)) | ALS_ON_0_ENABLE);

    if (!writeRegister(REG_ALS_CONF_0, config)) {
        _wire = nullptr;
        return false;
    }

    delay(CONVERSION_DELAY_MS);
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

    const uint8_t count = 1;
    if (_wire->requestFrom(_address, count) != count) {
        return false;
    }
    if (_wire->available() < count) {
        return false;
    }

    const int data = _wire->read();
    if (data < 0) {
        return false;
    }

    value = static_cast<uint16_t>(data & 0xFF);
    return true;
}

bool DeviceX::writeRegister(uint8_t reg, uint8_t data) {
    _wire->beginTransmission(_address);
    const bool queued = _wire->write(reg) == 1 && _wire->write(data) == 1;
    const bool sent = _wire->endTransmission() == 0;
    return queued && sent;
}
