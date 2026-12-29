# Publishing updates to Edge Add-ons

How a new version gets from a GitHub release to the Edge store. The listing's text and answers are in [edge-listing.md](edge-listing.md).

## Status

Version 1.0.1, submitted by hand on 2026-12-28, is [live in the store](https://microsoftedge.microsoft.com/addons/detail/companion-for-projectionl/jpnngemacbibcickehgllhghhfgnlbdg). Version 1.0.2, the first sent by the workflow below, was submitted for review on 2026-12-29.

## One-time setup

1. In Partner Center, under Microsoft Edge, open **Publish API**. If it offers "enable the new experience", click **Enable**. Then click **Create API credentials**, and note the Client ID, the API key, and the key's expiry date.
2. In this repository's Settings > Environments, create `edge-addons`. Limit it to the `main` branch and add yourself as a required reviewer, so nothing is submitted without a click.
3. In that environment, add these secrets:

| Name | Value |
| --- | --- |
| `EDGE_PRODUCT_ID` | The Product ID, from Partner Center's Extension overview page |
| `EDGE_CLIENT_ID` | The Client ID. The same for every extension on the publisher account. |
| `EDGE_API_KEY` | The API key. The same for every extension on the publisher account. |

API keys expire after about 10 weeks. Before publishing, check the expiry date on the Publish API page. If the key has expired, create a new one and replace `EDGE_API_KEY` in every repository that uses it. GitHub shares secrets between repositories only inside an organization, so on a personal account each repository keeps its own copy. No ID or key goes in this repository.

## Publishing an update

1. Raise the version in `package.json`, `package-lock.json`, and `extension/manifest.json`. A test checks that the package and the extension match.
2. Push to `main` and wait for the tests to pass.
3. Push a tag such as `v1.0.2`. The Release workflow builds the zip and attaches it to a GitHub release.
4. Run the **Publish to Edge Add-ons** workflow with that tag. It downloads the zip from the release, uploads it, waits for Microsoft's checks, and submits it for review.

The workflow is [publish-edge.yml](../../.github/workflows/publish-edge.yml), and the script it runs is [publish-edge.mjs](../../scripts/publish-edge.mjs).

## What the API cannot do

- Create a product or change its listing: description, images, privacy answers, or category. Those are edited by hand in Partner Center.
- Confirm approval. The workflow ends once the version is submitted; the review result appears in Partner Center.

Microsoft's reference: [Using the Edge Add-ons API](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api).
