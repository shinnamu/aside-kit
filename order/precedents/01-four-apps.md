# Precedent 01: four apps, one control panel

The Slack control panel is four separate Slack apps (agent, browser, pulse, routines), not one app with four personalities. Each app has its own manifest, its own icon and its own narrow scope set in `panel/slack/apps/`.

Why: one app that does everything cannot present a narrow identity, and a scope granted for one job becomes available to every job. Four apps keep each surface small enough to understand at a glance.

The receiver handles exactly the events the manifests subscribe. `EVENT_ROUTES` in `panel/slack/receiver.mjs` is held equal to the manifest subscriptions by a test, so no event can be handled without being subscribed.
