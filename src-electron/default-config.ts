export const DEFAULT_GLANCE_YAML = `# Glance personal dashboard configuration
# Edit directly here or use the Nimi YAML Widget Builder inside Glance.
# Documentation: https://github.com/glanceapp/glance/blob/main/docs/configuration.md

theme:
  presets:
    catppuccin-mocha:
      background-color: 240 21 15
      contrast-multiplier: 1.2
      primary-color: 217 92 83
      positive-color: 115 54 76
      negative-color: 347 70 65
    teal-city:
      background-color: 225 14 15
      primary-color: 157 47 65
      contrast-multiplier: 1.1
    paper-light:
      light: true
      background-color: 40 20 96
      primary-color: 215 70 42
      negative-color: 0 70 50
      contrast-multiplier: 1.3
      text-saturation-multiplier: 0.5

pages:
  - name: Home
    columns:
      - size: small
        widgets:
          - type: clock
            hour-format: 24h
            timezones:
              - timezone: America/Los_Angeles
                label: San Francisco
              - timezone: Europe/London
                label: London
              - timezone: Asia/Tokyo
                label: Tokyo

          - type: calendar
            first-day-of-week: monday

          - type: to-do
            title: Today's Focus
            id: home-focus

      - size: full
        widgets:
          - type: search
            search-engine: duckduckgo
            new-tab: true
            placeholder: Search the web or type !gh, !w, !yt...
            bangs:
              - title: GitHub
                shortcut: "!gh"
                url: https://github.com/search?q={QUERY}
              - title: Wikipedia
                shortcut: "!w"
                url: https://en.wikipedia.org/wiki/Special:Search?search={QUERY}
              - title: YouTube
                shortcut: "!yt"
                url: https://www.youtube.com/results?search_query={QUERY}

          - type: group
            widgets:
              - type: hacker-news
                limit: 12
                collapse-after: 6
              - type: lobsters
                limit: 12
                collapse-after: 6

          - type: rss
            title: Tech & Engineering
            limit: 12
            collapse-after: 5
            cache: 6h
            feeds:
              - url: https://selfh.st/rss/
                title: selfh.st
                limit: 4
              - url: https://simonwillison.net/atom/everything/
                title: Simon Willison
                limit: 4
              - url: https://www.joshwcomeau.com/rss.xml
                title: Josh Comeau
                limit: 4

      - size: small
        widgets:
          - type: weather
            location: San Francisco, United States
            units: metric
            hour-format: 24h

          - type: markets
            markets:
              - symbol: SPY
                name: S&P 500
              - symbol: BTC-USD
                name: Bitcoin
              - symbol: NVDA
                name: NVIDIA
              - symbol: AAPL
                name: Apple

          - type: bookmarks
            groups:
              - title: Developer
                links:
                  - title: GitHub
                    url: https://github.com/
                  - title: MDN Web Docs
                    url: https://developer.mozilla.org/
                  - title: Glance Docs
                    url: https://github.com/glanceapp/glance/blob/main/docs/configuration.md
              - title: Reading
                links:
                  - title: Hacker News
                    url: https://news.ycombinator.com/
                  - title: Lobsters
                    url: https://lobste.rs/
                  - title: Wikipedia
                    url: https://www.wikipedia.org/

  - name: Startpage
    width: slim
    center-vertically: true
    columns:
      - size: full
        widgets:
          - type: search
            search-engine: duckduckgo
            new-tab: true
            placeholder: Quick search...

          - type: bookmarks
            groups:
              - title: Daily
                links:
                  - title: GitHub
                    url: https://github.com/
                  - title: Hacker News
                    url: https://news.ycombinator.com/
                  - title: Wikipedia
                    url: https://www.wikipedia.org/
              - title: Reference
                links:
                  - title: Glance Configuration
                    url: https://github.com/glanceapp/glance/blob/main/docs/configuration.md
                  - title: Glance Themes
                    url: https://github.com/glanceapp/glance/blob/main/docs/themes.md
                  - title: Community Widgets
                    url: https://github.com/glanceapp/community-widgets

          - type: to-do
            title: Quick Tasks
            id: startpage-tasks
`;
