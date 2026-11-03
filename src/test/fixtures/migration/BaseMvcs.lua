--[[
    Filename:    BaseMvcs.lua
    Author:      <huachangmiao@tiffanyx.com>
    Datetime:    2015-04-28 11:59:45
    Description: File description
--]]

local BaseMvcs = class("BaseMvcs")

function BaseMvcs:ctor()

end

function BaseMvcs:getClassName()
    return self.__filename
end

function BaseMvcs:setClassName(name)
    self.__filename = name
end

-- 本地存储
-- data可以是table也可以是值
function BaseMvcs:saveLocalData(key, data)
    UserDefault:setStringForKey(self:getClassName() .. "_" .. key, serialize(data))
end

function BaseMvcs:loadLocalData(key)
    return unserialize(UserDefault:getStringForKey(self:getClassName() .. "_" .. key, ""))
end

return BaseMvcs
