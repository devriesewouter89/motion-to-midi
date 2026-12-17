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
   Keep the Live page open while playing; reconnect after reloading or
   navigating away.
4. For outputs that Android exposes to Web MIDI (such as compatible USB MIDI
   devices), use **Rescan** and select the output. Rescan does not scan for
   Bluetooth devices.

The Live log shows permission, connection, and sensor errors. You can test
motion and see the meter even without a MIDI output connected.