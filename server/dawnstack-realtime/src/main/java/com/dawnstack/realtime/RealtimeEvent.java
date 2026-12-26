package com.dawnstack.realtime;

import java.util.Map;

/** 实时事件：{ type, payload, ts } */
public record RealtimeEvent(String type, Map<String, Object> payload, long ts) {

    public static RealtimeEvent of(String type, Map<String, Object> payload) {
        return new RealtimeEvent(type, payload, System.currentTimeMillis());
    }
}
