package com.dawnstack.realtime;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.messaging.simp.config.MessageBrokerRegistry;
import org.springframework.web.socket.config.annotation.EnableWebSocketMessageBroker;
import org.springframework.web.socket.config.annotation.StompEndpointRegistry;
import org.springframework.web.socket.config.annotation.WebSocketMessageBrokerConfigurer;

/**
 * STOMP over WebSocket：客户端连接 /ws，订阅 /topic/team.{id}、/topic/session.{id} 等主题。
 * 集群化部署时可将 simpleBroker 替换为 Redis/RabbitMQ 中继（见 QS-DEV-001 第 17 章）。
 */
@Configuration
@EnableWebSocketMessageBroker
public class WebSocketConfig implements WebSocketMessageBrokerConfigurer {

    private static final String DEFAULT_ALLOWED_ORIGINS =
            "app://dawnstack,http://localhost:5173,http://127.0.0.1:5173";

    private final String[] allowedOriginPatterns;

    public WebSocketConfig(@Value("${dawnstack.security.ws-allowed-origins:" + DEFAULT_ALLOWED_ORIGINS + "}")
                           String allowedOrigins) {
        String[] parsed = java.util.Arrays.stream(allowedOrigins.split(","))
                .map(String::trim).filter(x -> !x.isBlank()).distinct().toArray(String[]::new);
        if (parsed.length == 0 || java.util.Arrays.asList(parsed).contains("*")) {
            throw new IllegalStateException("dawnstack.security.ws-allowed-origins 必须配置明确的来源，不能为空或仅为 *");
        }
        this.allowedOriginPatterns = parsed;
    }

    @Override
    public void registerStompEndpoints(StompEndpointRegistry registry) {
        // 默认只允许桌面端与本地 Vite 开发来源；部署时可通过 WS_ALLOWED_ORIGINS 覆盖为实际站点
        registry.addEndpoint("/ws").setAllowedOriginPatterns(allowedOriginPatterns);
        registry.addEndpoint("/ws").setAllowedOriginPatterns(allowedOriginPatterns).withSockJS();
    }

    @Override
    public void configureMessageBroker(MessageBrokerRegistry config) {
        config.enableSimpleBroker("/topic", "/queue");
        config.setApplicationDestinationPrefixes("/app");
    }
}
