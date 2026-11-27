# Bili duty bundle

`dsh-social-hub-bili` is Social Hub’s local copy of the installed `dsh-bili-scroll` 2.5.3 package. It keeps the `bili-scroll` Cordis entry and the `/api/bili-duty` settings API. Install it through the Social Hub profile cutover. The bundle does not check for or install upstream plugin updates.

The bundle uses the existing `$DSH_HOME/bili-duty` directory for settings, credentials, reports, the Python environment, and local scripts. It only seeds missing Python helpers and the duty charter. It does not overwrite an existing `$DSH_HOME/profiles/bili-duty` profile. Review changes to those files manually against the bundled sources. Normal operation continues to append logs and apply the user’s existing schedule and interaction settings.

The [upstream MIT license](LICENSE) and [third-party notices](NOTICE.md) apply to this copy. The bundled Python MCP server retains [its own MIT license](vendor/bilibili-mcp/LICENSE).
