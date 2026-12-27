# Server-Sent Events instead of WebSocket

The handover proposed WebSocket. Node has no WebSocket server built in, so it would need a package, and the proxy an extra switch. The game only needs "something changed" from server to page; everything else is a POST. So one `EventSource` per page gets ids of changed games, and the page loads the game again through the one function that decides what a player may see (`view()` in `server/games.mjs`). No game content ever goes through the stream.
