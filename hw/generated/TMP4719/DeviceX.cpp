#include "DeviceX.h"

namespace {
const unsigned long POWER_UP_MS = 15;
// conversion_time_ms is 18.2: round up to 19, plus 1 ms.
const unsigned long CONVERSION_WAIT_MS = 20;

const uint8_t REG_TEMPERATURE = 0x00;
const uint8_t REG_TEMPERATURE_2 = 0x10;
const uint8_t REG_TEMPERATURE_3 = 0x24;
}

DeviceX::DeviceX() : _wire(nullptr), _address(0x4D) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = nullptr;

    // Allow for the power-up time before the first access.
    delay(POWER_UP_MS + 1);

    wire.beginTransmission(address);
    if (wire.endTransmission() != 0) {
        return false;
    }

    // The spec lists no start-up writes.
    _wire = &wire;
    _address = address;
    return true;
}

bool DeviceX::read_temperature(float &value) {
    return readMeasurement(REG_TEMPERATURE, 7, 0, 1.0f, value);
}

bool DeviceX::read_temperature_2(float &value) {
    return readMeasurement(REG_TEMPERATURE_2, 7, 4, 16.0f, value);
}

bool DeviceX::read_temperature_3(float &value) {
    return readMeasurement(REG_TEMPERATURE_3, 7, 4, 16.0f, value);
}

bool DeviceX::readRegister(uint8_t reg, uint8_t &data) {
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
    if (_wire->requestFrom(_address, count) != count || _wire->available() < count) {
        return false;
    }

    const int received = _wire->read();
    if (received < 0) {
        return false;
    }
    data = static_cast<uint8_t>(received);
    return true;
}

bool DeviceX::readMeasurement(uint8_t reg, uint8_t fieldMsb, uint8_t fieldLsb,
                              float scaleDenominator, float &value) {
    if (_wire == nullptr) {
        return false;
    }

    // The device starts in its reset configuration; wait one conversion time
    // so that the result register holds a completed conversion.
    delay(CONVERSION_WAIT_MS);

    uint8_t data = 0;
    if (!readRegister(reg, data)) {
        return false;
    }

    const uint8_t width = fieldMsb - fieldLsb + 1;
    const uint16_t mask = static_cast<uint16_t>((1u << width) - 1u);
    int16_t field = static_cast<int16_t>((data >> fieldLsb) & mask);

    // Sign extension of the two's complement field.
    if (field & (1 << (width - 1))) {
        field -= static_cast<int16_t>(1 << width);
    }

    value = static_cast<float>(field) / scaleDenominator;
    return true;
}
