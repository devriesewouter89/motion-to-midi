# motion-to-midi

## Using the app on Android

1. Open the hosted app over **HTTPS** in Chrome on your phone. A local file or
   an `http://` address on your network won't work for these browser APIs.
2. On **Live**, tap **Start Sensors** and move the phone. The meter should
   respond and the button should say **Sensors Active** once data arrives.
   If it says **No Motion Data**, check Chrome's site settings for Motion sensors.
3. For a Bluetooth LE MIDI receiver, turn on Bluetooth, put the receiver in
   discovery mode, and tap **Connect BLE MIDI**. Choose the receiver in
   Chrome's picker. It will be selected in the output list once connected.
   Keep the Live page open while playing. It retries dropped BLE connections
   three times without opening the picker. If the receiver stays disconnected
   or you reload or navigate away, tap **Connect BLE MIDI** again.
4. For outputs that Android exposes to Web MIDI (such as compatible USB MIDI
   devices), use **Rescan** and select the output. Rescan does not scan for
   Bluetooth devices.

The Live log shows permission, connection, and sensor errors. You can test
motion and see the meter even without a MIDI output connected.

For double taps, enable **Double Tap** in **Gestures** and save. **Single Tap**
can be off. Tap the phone twice with two distinct impacts. Both must reach
the tap threshold in **Calibrate**, and the second must start at least 65 ms
after the first and within the configured **Window (ms)**. After adjusting
settings, return to **Live** and check the log for `DoubleTap` and its CC number.