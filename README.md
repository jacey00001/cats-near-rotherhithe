# Cats near Rotherhithe

A phone-friendly dashboard of cats and kittens waiting for homes at rescue centres within about 5 miles of Rotherhithe, London SE16.

- `site/index.html` – the dashboard (plain HTML, no build step)
- `site/data/cats.json` – the current listings
- `scripts/scrape.mjs` – reads each rescue's public listings (Node 20+, no dependencies)
- `.github/workflows/update.yml` – runs the scraper every 3 hours and publishes the site with GitHub Pages

## Sources

| Rescue | How it is read |
| --- | --- |
| Celia Hammond Animal Trust (Lewisham, Canning Town) | Their site's public WordPress JSON feed |
| Battersea (London centre) | The rehoming gallery pages |
| Cats Protection (Blackheath & Deptford) | The branch's adopt-a-cat list |

RSPCA and the national Cats Protection search need a postcode search in a browser, so the dashboard links to them instead.

Listings, photos and descriptions belong to the rescues. This page only keeps a short excerpt and links back to each cat's own page. Always confirm availability with the rescue.

## Run it yourself

```
node scripts/scrape.mjs
python -m http.server 4173 --directory site
```

To add a rescue, add an entry to `SHELTERS` and a scraper function in `scripts/scrape.mjs`.
