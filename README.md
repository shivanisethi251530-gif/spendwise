# SPENDWISE: Spend Smarter. Understand Better.

A free, private spending tracker that runs entirely in your browser. No server, no account, no cost.

## Features
- Set a monthly budget and get alerts at 50, 75, 90 and 100 percent
- Log daily expenses or upload a CSV or bank statement
- Plain-English dashboard: daily allowance, money health score, spending style, what-if savings slider
- Charts, spending calendar, unusual-spend flags and a question-answering assistant
- PDF and CSV reports, plus backup and restore

## Privacy
All data is stored in your own browser (localStorage). Nothing is sent to any server.

## Run locally
Open `index.html` in a browser. An internet connection is needed for the charts, PDF builder and font (loaded from cdnjs and Google Fonts).

## Deploy on GitHub Pages
1. Create a new public repository on GitHub.
2. Upload `index.html`, `.nojekyll` and `README.md`.
3. Go to Settings, then Pages, choose "Deploy from a branch", select `main` and `/ (root)`, and save.
4. Your site appears at `https://YOUR-USERNAME.github.io/REPO-NAME/` after a minute or two.

## Tech
HTML, CSS, JavaScript, Chart.js, jsPDF. Single file, no build step.
