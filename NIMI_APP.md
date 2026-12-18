# Glance

Glance is a fast, distraction-free personal life dashboard powered by an embedded single-binary Go server. It brings your clocks, calendar, to-do list, RSS feeds, Hacker News, Lobsters, weather, markets, and bookmarks together into a calm, customizable startpage.

## What You Can Do

- **Start your day in one place**: View live world clocks, calendar, local to-dos, curated feeds, weather forecasts, market tickers, and bookmarks across multiple tabs.
- **Customize layouts with `glance.yml`**: Add pages, reorder columns, switch built-in color themes, or configure any standard Glance widget directly in YAML.
- **Generate an AI Daily Briefing (on demand)**: Open the **Briefing** drawer to synthesize a concise, grounded executive summary from the feeds, weather, markets, and tasks currently visible on your dashboard.
- **Build widgets from natural language**: Switch to **YAML Widget Builder** inside the Briefing drawer to describe new widgets or layout changes (for example, adding an AI research RSS feed or world clocks), preview the validated YAML, and apply it directly to `glance.yml` with instant hot reload.

## First Steps

1. Launch Glance — it provisions a ready-to-use `glance.yml` inside your Nimi host profile automatically with no login wall.
2. Browse the **Home** and **Startpage** tabs, check off tasks in the To-do widget, or switch color palettes with the theme picker in the top-right header.
3. Click the subtle **Briefing** button in the bottom-right corner whenever you want to summarize your dashboard or edit `glance.yml`.
4. To use AI Daily Briefing or AI YAML generation, select a text model in the **Briefing** model pill or connect your Nimi Runtime when prompted.

## Configuration & Model Slot

- **AI Daily Briefing & Config Architect (`briefing`)**: Uses your configured Nimi `text.generate` model only when you click **Generate Briefing** or **Generate YAML**. Glance never triggers AI requests automatically on startup.
- **Manual YAML editing**: You can edit `glance.yml` directly in the **YAML Widget Builder** tab or open the file in your system file manager. Every save is validated against Glance's Go configuration engine before updating the file, and the previous version is backed up to `glance.yml.bak`.

## Data & Privacy

- **App-owned local storage**: Your `glance.yml`, backup `glance.yml.bak`, To-do widget items, and theme selection stay inside your Nimi-assigned Electron profile directory on this computer.
- **External feed requests**: Online widgets (such as RSS feeds, Hacker News, Lobsters, Open-Meteo weather, and market quotes) fetch public data directly from their configured sources when internet access is available. Offline-capable widgets (Clock, Calendar, To-do, Bookmarks, Search) continue working without network access.
- **No telemetry**: Glance collects no analytics or usage telemetry.

## Limitations

- Server-monitoring widgets that depend on Linux-specific `/proc` or local Docker sockets require the corresponding host services to be running and accessible.
- External links from feeds, bookmarks, and search open in your system default web browser.

## Help & Upstream Project

- Upstream Glance documentation and widget reference: https://github.com/glanceapp/glance/blob/main/docs/configuration.md
- Nimi adaptation repository and issue tracker: https://github.com/nimiplatform/glance/issues
