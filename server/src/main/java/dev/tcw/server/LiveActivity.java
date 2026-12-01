package dev.tcw.server;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.websocket.*;
import jakarta.websocket.server.ServerContainer;
import jakarta.websocket.server.ServerEndpointConfig;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
class LiveActivity {
    private final AuthService auth;
    private final ActivityFeed feed;
    private final ObjectMapper json;
    private final Map<Session, Client> clients = new ConcurrentHashMap<>();
    private final Semaphore connections = new Semaphore(64);
    private final ServerEndpointConfig endpoint;

    LiveActivity(AuthService auth, ActivityFeed feed, ObjectMapper json) {
        this.auth = auth;
        this.feed = feed;
        this.json = json;
        this.endpoint = ServerEndpointConfig.Builder.create(LiveEndpoint.class, "/live")
            .configurator(new ServerEndpointConfig.Configurator() {
                @Override public <T> T getEndpointInstance(Class<T> type) { return type.cast(new LiveEndpoint()); }
            }).build();
    }

    @GetMapping("/live")
    void upgrade(HttpServletRequest request, HttpServletResponse response) throws IOException, DeploymentException {
        if (!"websocket".equalsIgnoreCase(request.getHeader("Upgrade"))) {
            response.setStatus(HttpServletResponse.SC_BAD_REQUEST);
            return;
        }
        var container = (ServerContainer) request.getServletContext().getAttribute(ServerContainer.class.getName());
        container.upgradeHttpToWebSocket(request, response, endpoint, Map.of());
    }

    private static class Client {
        final Instant opened = Instant.now();
        volatile String tokenHash;
        List<ActivityFeed.ProjectActivity> last;
        Instant sent;
    }

    private class LiveEndpoint extends Endpoint {
        @Override public void onOpen(Session session, EndpointConfig config) {
            if (!connections.tryAcquire()) {
                close(session, CloseReason.CloseCodes.TRY_AGAIN_LATER);
                return;
            }
            session.setMaxTextMessageBufferSize(256);
            session.getAsyncRemote().setSendTimeout(3000);
            var client = new Client();
            clients.put(session, client);
            session.addMessageHandler(String.class, message -> {
                if (client.tokenHash != null) {
                    close(session, CloseReason.CloseCodes.VIOLATED_POLICY);
                    return;
                }
                try { client.tokenHash = auth.require(message).tokenHash(); }
                catch (ApiFailure failure) { close(session, () -> 4401); }
                catch (RuntimeException failure) { close(session, CloseReason.CloseCodes.UNEXPECTED_CONDITION); }
            });
        }

        @Override public void onClose(Session session, CloseReason reason) { release(session); }
        @Override public void onError(Session session, Throwable error) { close(session, CloseReason.CloseCodes.UNEXPECTED_CONDITION); }
    }

    @Scheduled(fixedDelay = 1500)
    void publish() {
        clients.forEach((session, client) -> {
            try {
                var now = Instant.now();
                if (client.tokenHash == null) {
                    if (Duration.between(client.opened, now).toSeconds() >= 5) close(session, () -> 4401);
                    return;
                }
                var who = auth.requireHash(client.tokenHash);
                var current = feed.snapshot(who.user().id());
                if (current.equals(client.last) && Duration.between(client.sent, now).toSeconds() < 20) return;
                client.last = current;
                client.sent = now;
                session.getAsyncRemote().sendText(json.writeValueAsString(current), result -> {
                    if (!result.isOK()) close(session, CloseReason.CloseCodes.UNEXPECTED_CONDITION);
                });
            } catch (ApiFailure failure) {
                close(session, () -> 4401);
            } catch (IOException | RuntimeException failure) {
                close(session, CloseReason.CloseCodes.UNEXPECTED_CONDITION);
            }
        });
    }

    private void release(Session session) {
        if (clients.remove(session) != null) connections.release();
    }

    private void close(Session session, CloseReason.CloseCode reason) {
        release(session);
        try { session.close(new CloseReason(reason, "")); }
        catch (IOException ignored) { }
    }
}
