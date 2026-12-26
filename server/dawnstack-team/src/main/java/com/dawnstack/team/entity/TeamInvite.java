package com.dawnstack.team.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_team_invite")
public class TeamInvite {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long teamId;
    private String code;
    private String role;
    private Long createdBy;
    private OffsetDateTime expiresAt;
    private Long usedBy;
    private OffsetDateTime usedAt;
    private OffsetDateTime createdAt;
}
