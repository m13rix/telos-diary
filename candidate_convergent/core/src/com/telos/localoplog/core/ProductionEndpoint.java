package com.telos.localoplog.core;

/** Exact, owned production aliases only. Custom servers, paths and development URLs are untouched. */
public final class ProductionEndpoint {
    public static final String CANONICAL = "https://diary.telos-spark.com";
    public static final String ORIGINAL = "https://diary.13.60.94.169.nip.io";
    private ProductionEndpoint() {}

    public static String networkOrigin(String saved) {
        return ORIGINAL.equals(saved) ? CANONICAL : saved;
    }

    /**
     * Network moves must not move an offering's journal. The first public Android releases used
     * ORIGINAL in their filename hash; retain exactly that identity for the canonical alias too.
     */
    public static String journalOrigin(String networkOrigin) {
        return CANONICAL.equals(networkOrigin) ? ORIGINAL : networkOrigin;
    }
}
