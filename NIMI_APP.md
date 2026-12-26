# Glance

Open **Home** and add a task to **Today's Focus**. Check the calendar and compare the time in San Francisco, London and Tokyo before planning a call. Switch to **Startpage** for search, bookmarks and a separate **Quick Tasks** list.

## Make the dashboard your own

Glance creates a starter dashboard on this computer. You can use it without a separate Glance account. Online widgets fetch feeds, weather and market quotes directly from their sources. A slow or unavailable source can leave a widget without current results. Links open in your default browser.

Open **Briefing** and select **YAML Widget Builder** to edit `glance.yml`. You can change the cities, feeds and bookmarks or add a page. Review your changes and choose **Apply to glance.yml**. Glance validates the file and backs up the previous version as `glance.yml.bak`.

## Optional AI features and your data

Choose a text model in Nimi Center when prompted. **Generate Briefing** sends a snapshot of the current dashboard, including visible tasks, to that model. **Generate YAML** sends your request and the current configuration. Check for private links and credentials before using a cloud model.

Your settings, backup and tasks stay in Glance's local data on this computer. Widgets that check local servers or Docker need access to the relevant services.

See the [widget guide](https://github.com/glanceapp/glance/blob/main/docs/configuration.md) or [report a problem](https://github.com/nimiplatform/glance/issues).
