# Security

Report vulnerabilities privately through the repository's Security tab. If private reporting is unavailable, contact [AppForge Solution Kft.](https://appforge.hu) to arrange a private channel. Include the affected version, runtime, a minimal synthetic input and the observed and expected behaviour. Omit credentials, signed URLs and private weather or flight data. Please allow time for a fix before public disclosure.

Security fixes target the latest release. Treat remote forecasts and inventories as untrusted. Restrict outbound requests to approved origins and redirect destinations, set a timeout, bound inventory and input sizes before buffering, and keep the index and data on the same immutable object version. A successful range check cannot authenticate meteorological data.

Use the iterator or small byte ranges in memory-constrained environments. Limits on decoded fields are independent of input size. The CLI reads a local file into memory. For untrusted workloads enforce process memory and CPU limits as well.

These calculations have no operational certification. Independently validate forecasts, model assumptions and outputs before any safety-related use.
