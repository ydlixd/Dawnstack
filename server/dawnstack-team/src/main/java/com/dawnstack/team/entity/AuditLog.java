package com.dawnstack.team.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_audit_log")
public class AuditLog {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long teamId;
    private Long actorId;
    private String action;
    private String resourceType;
    private String resourceId;
    private String detail;
    private String ip;
    private OffsetDateTime createdAt;
}
