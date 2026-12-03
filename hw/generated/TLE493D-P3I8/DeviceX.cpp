#include "DeviceX.h"

namespace {
const uint8_t CRC_POLYNOMIAL = 0x2F;
const uint8_t CRC_INIT = 0x00;
const uint8_t CRC_XOR_OUT = 0x00;
const uint8_t POWER_UP_DELAY_MS = 2;  // 0.075 ms rounded up, plus 1 ms
const uint8_t RESPONSE_BYTES = 2;     // one data byte and one CRC byte
}

DeviceX::DeviceX() : _wire(nullptr), _address(0x00) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = nullptr;

    delay(POWER_UP_DELAY_MS);

    wire.beginTransmission(address);
    if (wire.endTransmission() != 0) {
        return false;
    }

    // The spec lists no start-up writes.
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

    if (_wire->requestFrom(_address, RESPONSE_BYTES) != RESPONSE_BYTES) {
        return false;
    }
    if (_wire->available() < RESPONSE_BYTES) {
        return false;
    }

    const int data = _wire->read();
    const int crc = _wire->read();
    if (data < 0 || crc < 0) {
        return false;
    }
    if (crc8(static_cast<uint8_t>(data)) != static_cast<uint8_t>(crc)) {
        return false;
    }

    value = static_cast<uint8_t>(data);
    return true;
}

// CRC-8 over one data byte, processed MSB first.
uint8_t DeviceX::crc8(uint8_t data) {
    uint8_t crc = CRC_INIT ^ data;
    for (uint8_t bit = 0; bit < 8; ++bit) {
        if (crc & 0x80) {
            crc = static_cast<uint8_t>((crc << 1) ^ CRC_POLYNOMIAL);
        } else {
            crc = static_cast<uint8_t>(crc << 1);
        }
    }
    return crc ^ CRC_XOR_OUT;
}
