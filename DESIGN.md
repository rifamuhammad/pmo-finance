# PMO UTama Finance ERP

The login and module picker share an illustrated campus scene. Inside a module, the page title, reporting period, financial amounts and available actions take priority.

## Typography

- Use the self-hosted Geist and Geist Mono fonts in `apps/web/src/assets/fonts/`. Reserve Georgia and italic emphasis for the login and welcome headings.
- Keep form controls in the surrounding font. Use a 16px root and 14px body text.
- Scale workspace headings from 23px to 30px. Use 20–24px for key figures and 12–14px for table text and labels.
- Use tabular figures for amounts, align numeric columns to the right and keep rupiah values together. Use monospace for document codes.

## Colour and illustration

- Use the shared tokens in `apps/web/src/assets/finance.css`. Body text uses #142f4b, secondary text #51657c, borders #dce3e9 and actions #104f94.
- Give the primary metric a navy #153b61 surface with the fine line pattern in `engraving.svg`. Keep supporting metrics on white.
- Use gold sparingly for selected navigation icons and details in illustrations. Pair status colours with a visible label.
- Use `campus.webp` on the entry screens and `ModuleIllustration.vue` for module choices. Keep the document and print layouts independent from screen styles.

## Navigation and layout

- The module picker at `/` offers Penerimaan, Pengeluaran and Akuntansi according to each user's permissions. Show future modules separately.
- Keep the white collapsible sidebar, search and account controls consistent across modules. Give each feature its own page and keep navigation in the shell.
- On small screens, use the Menu drawer. Group each daily transaction and cost request with its amount, status and actions. Contain scrolling within wide tables or filter rows.
- Keep chart labels aligned with their data across screen sizes. Make weekly cash values available by keyboard and in the detail table. Respect reduced motion preferences.
