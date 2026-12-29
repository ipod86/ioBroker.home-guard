# Older Changelog

<!-- older entries moved here by release-script -->

### 0.3.1 (2026-11-18)
* (ipod86) feat: messengers sent to directly in their own format: in addition Gotify, SMS (gsmsms, seven.io), Discord, MAX, ioBroker Visu app and Synology Chat; only supported and installed messengers can be chosen, each with its own fields
* (ipod86) change: no more generic notification format and free instance input – other messengers via the notification manager

### 0.3.0 (2026-11-18)
* (ipod86) simulation: time window per device – in the evening, the whole day or own times – with own count (also a range like 1-3 = random each day) and duration
* (ipod86) Amazon Echo (alexa2): per Echo for the alarm (volume, sound, announcement) and as radio in the simulation (station or random station, volume, time window, learning); setup assistant page "Alexa"
* (ipod86) setup assistant: the Alexa page asks every setting one by one with an explanation; the lamp page explains the table column by column

### 0.2.1 (2026-11-16)
* (ipod86) fix: panel – the PIN keypad was white with invisible keys in a dark theme; it now uses the colours of the panel

### 0.2.0 (2026-11-15)
* (ipod86) fix: evening and morning light also work when the presence simulation is not used
* (ipod86) setup assistant: guided first setup – first what you want to use and what you have, then only the pages that fit; automatic search, suggested times and a final check; the other tabs appear when it is finished
* (ipod86) simulation: the type "TV / device" is now called "Device / scene / script" – any state can be switched while simulating
* (ipod86) settings: evening and morning each have their own section (times, brightness); shown only when the evening/morning light or the simulation uses them
* (ipod86) morning light off: own offset after sunrise, latest time, brightness sensor; panel shows "on" and "off" side by side for evening and morning light
* (ipod86) simulation lamps: own function for the morning light; in the table a lamp has roles (evening, morning, short visits, bedtime – several at once) instead of one type; older tables are converted automatically
* (ipod86) evening/morning light: switching on and off as states (`control.eveningOn` …) and switches in the panel, only shown when set up; the simulation runs only coupled (alarm system/nobody at home), the manual switch `simulation.enabled` was removed
* (ipod86) learned simulation: choose the learned day by weekday/weekend (default, more variety) or by the same day of the week (only with at least 3 of them)

### 0.1.1 (2026-11-14)
* (ipod86) internal: timer variable renamed (repochecker W5051); first release published automatically via GitHub (trusted publishing)

### 0.1.0 (2026-11-14)
* (ipod86) initial release: alarm system with full, perimeter and night protection, presence simulation (dusk, learned, combined) and widget (web component; AURA 0.106.0+, vis-2 2.20.7+ and other visualisations)
## 0.5.3 (2026-11-26)
* (ipod86) new: option "Acknowledge only with the PIN" and state `control.ackPin` (write the PIN to acknowledge) – off by default; without it the message says clearly that the system stays armed; the setup assistant explains acknowledging and switching off in detail
* (ipod86) after acknowledging an alarm while armed, the next sensor triggers at once (no new entry delay)
* (ipod86) new: further sensors during a running alarm are reported once each (message, logbook) and the Echos announce all of them; the alarm duration now names sirens, Echos and lamps; new option "Sound again on further movement or another sensor" (after the alarm duration)
* (ipod86) new: "Test alarm sound" button for every Echo (Echo table and tab Actions & test)
* (ipod86) fix: Echo alarm sounds really play now (Amazon routine sounds instead of SSML audio); volume is set back afterwards; mostly siren (3× before and after the announcement), rounds follow without a pause, default volume 100, a replacement sound if Amazon removes the chosen one
* (ipod86) fix: walk test errors logged in English, zh-cn text translated, unused translations removed

## 0.5.2 (2026-11-25)
* (ipod86) fix: clearer texts in the settings and the setup assistant; hints name the pages as the page list does

## 0.5.1 (2026-11-25)
* (ipod86) change: setting "after disarming without presence" – new name, only shown when persons are set up
* (ipod86) change: walk test – the door lock is shown below the sensors with its current state and no longer counts

## 0.5.0 (2026-11-25)
* (ipod86) feat: walk test – the door lock is its own check point (unlock once)
* (ipod86) feat: setting "after disarming": simulation off until armed again (default), simulation again after some minutes, or arm again after some minutes when nobody is at home
* (ipod86) fix: the presence simulation (lamps, TV, Echo radio) stops at once when the system is disarmed, not only when the presence detection notices
* (ipod86) feat: walk test with a live list in the settings (red cross turns into a green tick)

## 0.4.0 (2026-11-20)
* (ipod86) feat: "tilted is OK" per window handle, bypass open contacts when arming, duress PIN, walk test
* (ipod86) fix: setup assistant – sensor rows without a tick no longer count as "already set up"; the automatic search ticks the matching question instead

## 0.3.4 (2026-11-20)
* (ipod86) fix: review findings – logs in English only, failures of background tasks are logged, texts of the setup assistant and the test alarm in all admin languages, corrected translations
* (ipod86) change: admin – wide tables (sensors, lamps, Echos, messengers) as cards, reaction only for danger detectors, Alexa page in the assistant also for Echos already set up, clearer texts

## 0.3.3 (2026-11-20)
* (ipod86) feat: new column "ignore at home" in the sensor table – doors and windows you open at home (e.g. the bedroom window) are ignored in perimeter and night protection, with an info log line when opened

## 0.3.2 (2026-11-19)
* (ipod86) feat: automatic search also finds sensors without functions and lists them unticked in the sensor table
* (ipod86) feat: notification tab shows the status of the notification manager
* (ipod86) change: shorter messenger settings
* (ipod86) fix: better detection in the search (aliases, door locks, contacts, doorbells, thermostat windows)
