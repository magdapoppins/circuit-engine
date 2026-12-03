// Prints acceleration, angular rate and die temperature once per second. HAND-WRITTEN.
#include <Arduino.h>
#include <Wire.h>
#include <MPU6050.h>

MPU6050 imu;
bool ready = false;

static void connect() {
  ready = imu.begin(0x68);
  if (!ready) {
    Serial.printf("MPU6050: %s (WHO_AM_I=0x%02X): check wiring, pull-ups, AD0\n", imu.status(), imu.whoAmI());
  } else if (imu.isClone()) {
    Serial.printf("MPU6050: clone detected (WHO_AM_I=0x%02X), continuing\n", imu.whoAmI());
  } else {
    Serial.println("MPU6050: ok (WHO_AM_I=0x68)");
  }
}

void setup() {
  Serial.begin(115200);
  delay(1500);  // time for a USB serial monitor to attach
  Wire.begin();  // board default pins; use Wire.begin(sda, scl) for others
  connect();
}

void loop() {
  if (!ready) connect();
  if (ready) {
    float ax, ay, az, gx, gy, gz, t;
    if (imu.readAccel(ax, ay, az) && imu.readGyro(gx, gy, gz) && imu.readTemperature(t)) {
      Serial.printf("a=%.2f %.2f %.2f g  gyro=%.1f %.1f %.1f deg/s  T=%.1f C%s\n", ax, ay, az, gx, gy, gz, t,
                    imu.isClone() ? "  [clone]" : "");
    } else {
      Serial.println("MPU6050: read failed");
      ready = false;
    }
  }
  delay(1000);
}
