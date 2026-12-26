package com.dawnstack.team.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_team")
public class Team {
    @TableId(type = IdType.AUTO)
    private Long id;
    private String name;
    private Long ownerId;
    /** 团队知识库编辑策略：ALL / ADMIN_CREATOR */
    private String kbEditPolicy;
    private OffsetDateTime createdAt;
}
