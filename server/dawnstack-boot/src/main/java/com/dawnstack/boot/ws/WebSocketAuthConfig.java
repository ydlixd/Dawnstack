package com.dawnstack.boot.ws;

import org.springframework.context.annotation.Configuration;
import org.springframework.messaging.simp.config.ChannelRegistration;
import org.springframework.web.socket.config.annotation.WebSocketMessageBrokerConfigurer;

/** 将 STOMP 鉴权拦截器注册到客户端入站通道（与 dawnstack-realtime 的 WebSocketConfig 共同生效）。 */
@Configuration
public class WebSocketAuthConfig implements WebSocketMessageBrokerConfigurer {

    private final StompAuthChannelInterceptor interceptor;

    public WebSocketAuthConfig(StompAuthChannelInterceptor interceptor) {
        this.interceptor = interceptor;
    }

    @Override
    public void configureClientInboundChannel(ChannelRegistration registration) {
        registration.interceptors(interceptor);
    }
}
