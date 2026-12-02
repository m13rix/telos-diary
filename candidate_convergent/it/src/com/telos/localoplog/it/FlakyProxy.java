package com.telos.localoplog.it;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

/**
 * A one-request-at-a-time TCP proxy in front of the real server, so the tests can take the network
 * away for real (connection refused) or lose a response after the server has committed.
 * It is not a mock: the bytes are the bytes, and the server is the real candidate3 build.
 */
public final class FlakyProxy {
    private final ServerSocket listener;
    private final String upstreamHost;
    private final int upstreamPort;
    private volatile boolean dropping;
    private volatile boolean paused;
    private volatile int refuseOpsStatus;
    public volatile boolean lastRequestDropped;
    public volatile boolean lastOpsRefused;

    public FlakyProxy(String host, int port) throws IOException {
        this.upstreamHost = host;
        this.upstreamPort = port;
        this.listener = new ServerSocket();
        this.listener.setReuseAddress(true);
        this.listener.bind(new InetSocketAddress("127.0.0.1", 0));
        Thread t = new Thread(this::acceptLoop, "flaky-proxy");
        t.setDaemon(true);
        t.start();
    }

    public int port() { return listener.getLocalPort(); }

    public void dropNextResponse() { dropping = true; }

    /** Take the network away without changing the port, so the client's journal key is stable. */
    public void pause() { paused = true; }

    public void resume() { paused = false; }

    /**
     * Answer the next /api/ops with an HTTP error instead of forwarding it. This is how a real
     * server answers a batch it will not even look at (too large, wrong shape, body limit): the
     * response says nothing about the statements inside.
     */
    public void refuseNextOps(int status) {
        refuseOpsStatus = status;
        lastOpsRefused = false;
    }

    private void acceptLoop() {
        while (!listener.isClosed()) {
            Socket client = null;
            try {
                client = listener.accept();
                handle(client);
            } catch (IOException e) {
                if (listener.isClosed()) return;
            } finally {
                try { if (client != null) client.close(); } catch (IOException ignored) { }
            }
        }
    }

    private void handle(Socket client) throws IOException {
        if (paused) return; // accepted and closed: the client sees a dead connection
        client.setSoTimeout(8000);
        InputStream in = client.getInputStream();
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int state = 0;
        while (state < 4) {
            int b = in.read();
            if (b < 0) return;
            head.write(b);
            if ((state == 0 || state == 2) && b == '\r') state++;
            else if ((state == 1 || state == 3) && b == '\n') state++;
            else state = 0;
        }
        String headerText = new String(head.toByteArray(), StandardCharsets.ISO_8859_1);
        int len = 0;
        for (String line : headerText.split("\r\n")) {
            if (line.toLowerCase().startsWith("content-length:")) {
                len = Integer.parseInt(line.substring(15).trim());
            }
        }
        byte[] body = new byte[len];
        int read = 0;
        while (read < len) {
            int n = in.read(body, read, len - read);
            if (n < 0) break;
            read += n;
        }

        if (refuseOpsStatus > 0 && headerText.contains(" /api/ops ")) {
            int status = refuseOpsStatus;
            refuseOpsStatus = 0;
            lastOpsRefused = true;
            String errorBody = "{\"error\":\"bad-batch\"}";
            byte[] bytes = errorBody.getBytes(StandardCharsets.UTF_8);
            String refuseHead = "HTTP/1.1 " + status + " Bad Request\r\n"
                    + "Content-Type: application/json\r\n"
                    + "Content-Length: " + bytes.length + "\r\n"
                    + "Connection: close\r\n\r\n";
            OutputStream co = client.getOutputStream();
            co.write(refuseHead.getBytes(StandardCharsets.ISO_8859_1));
            co.write(bytes);
            co.flush();
            return;
        }

        try (Socket up = new Socket(upstreamHost, upstreamPort)) {
            up.setSoTimeout(15000);
            OutputStream out = up.getOutputStream();
            out.write(headerText.getBytes(StandardCharsets.ISO_8859_1));
            out.write(body, 0, read);
            out.flush();
            ByteArrayOutputStream resp = new ByteArrayOutputStream();
            InputStream upIn = up.getInputStream();
            byte[] buf = new byte[8192];
            int n;
            try {
                while ((n = upIn.read(buf)) != -1) resp.write(buf, 0, n);
            } catch (IOException ignored) {
            }
            if (dropping) {
                dropping = false;
                lastRequestDropped = true;
                return; // the server committed; the client never learns the answer
            }
            OutputStream co = client.getOutputStream();
            co.write(resp.toByteArray());
            co.flush();
        }
    }
}
