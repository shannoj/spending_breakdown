# Chase Transaction Categorizer

A lightweight, browser-only app for categorizing Chase credit card transactions and visualizing spending by category.

No server, no data sent anywhere — everything runs locally in your browser.

## Features

- Drag and drop your Chase CSV export to load transactions
- Create and rename custom spending categories with custom colors
- Drag transactions from the list into category buckets
- Live doughnut chart updates as you categorize
- Filter/search transactions
- Export categorized transactions back to CSV

## Usage

### Getting your Chase CSV

1. Log in to [chase.com](https://chase.com)
2. Open your credit card account
3. Click **Download account activity**
4. Select **CSV** format and choose a date range
5. Save the file

### Running the app

No build step required. Just open `index.html` in a browser:

```bash
open index.html
```

Or serve it locally with any static server:

```bash
npx serve .
# or
python3 -m http.server 8080
```

Then go to `http://localhost:8080`.

## Project structure

```
chase-categorizer/
├── index.html   # App shell and markup
├── style.css    # All styles (light + dark mode)
├── app.js       # All logic (CSV parsing, drag-drop, chart)
└── README.md
```

## CSV format

The parser looks for columns named `Transaction Date`, `Description`, and `Amount`. It filters to debits only (negative amounts in Chase exports). It should work with any standard Chase activity CSV export.

## License

MIT
