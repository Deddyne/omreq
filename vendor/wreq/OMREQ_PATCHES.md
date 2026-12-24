# Omreq transport backport

Base: published wreq 0.16.5, VCS bb52ee29b1a990fdf9b78a3861c2c92a5e90f6d7.
The additional optional
`trust_anchors` and `grease_sigalgs_enabled` fields and connector application
come from upstream cd76bcdf1307153de289d34e072528bdf0510a3b. Their defaults
remain None. All original source is Apache-2.0, with LICENSE retained.

Omreq also adds optional physical socket hooks through TCP creation/connector
configuration. Address candidates share one logical reservation until the
last socket drops. The hook wakes pending connect, read and write polls on
close. Losing a pool race cancels a pending capacity wait. An already
reserved handshake may finish into the pool.

An optional request extension carries a dial observer through the connector
without changing the pool key. It checks whether a dial is allowed before
DNS and capacity eviction, accounts for each candidate after admission
before socket creation, and measures completed TCP handshakes before TLS.
Without observers, the transport follows upstream behavior.
The inner cancelled-request replay switch is exposed separately: the outer
retry policy does not control that loop. Omreq explicitly disables both.

See ../../patches/transport.json for provenance, companion pinned TLS crates,
reason and removal condition. This is an internal qualification candidate;
it is not a claim of verified Chrome support.
