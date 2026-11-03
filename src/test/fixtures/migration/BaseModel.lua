--[[
    Filename:    BaseModel.lua
    Author:      <huachangmiao@tiffanyx.com>
    Datetime:    2015-04-27 17:37:39
    Description: File description
--]]

-- 正常情况下, 其他model, view, server无法直接获取到Model的实例, 只能通过manager操作
local BaseModel = class("BaseModel", BaseMvcs)

function BaseModel:ctor()
    BaseModel.super.ctor(self)
    self._data = {}

    self.__listeners = {}
    self.__eventTarget = {}
    self.__lock = false
end

function BaseModel:init( )

end

function BaseModel:destroy()
    ModelManager:clearSelfTimer(self)
    self._data = nil
    self:removeGlobalResponseListener()
    self:removeGlobalResponseListenerAfter()
end

function BaseModel:clear()
    self._data = {}
end

function BaseModel:getData()
    return self._data
end

function BaseModel:checkData()

end
 
-- 子类覆盖此方法来存储数据
function BaseModel:setData(data)
    self._data = data
    self:reflashData()
end

function BaseModel:isEmpty()
    return (next(self._data) == nil)
end

-- 监听数据刷新
function BaseModel:addReflashListener(baseMvcs)
    self.__listeners[baseMvcs] = true
end

function BaseModel:removeReflashListener(baseMvcs)
    self.__listeners[baseMvcs] = nil
end

-- 发送事件刷新的事件
function BaseModel:reflashData(data)
    self:dispatchReflashEvent(data)
    pcall(function () self:patch() end)
end

function BaseModel:patch()

end

function BaseModel:dispatchReflashEvent(data)
    local modelName = self:getClassName()
    for baseMvcs, _ in pairs(self.__listeners) do
        baseMvcs:dispatchReflash(modelName, data)
    end
end

-- 新增model监听
function BaseModel:listenReflash(modelname, callback)
    ModelManager:listenModelReflash(modelname, self)
    self.__eventTarget[modelname] = specialize(callback, self)
end

function BaseModel:clearListen()
    for modelname, _ in pairs(self.__eventTarget) do
        ModelManager:removeModelReflashListener(modelname, self)
    end
    self.__eventTarget = {}
end


function BaseModel:dispatchReflash(modelname, data)
    -- 避免重复调用
    if self.__lock then return end
    self.__lock = true
    self.__eventTarget[modelname](data)
    self.__lock = false
end

--全局监听，在分发事件之前处理，注意：在同一个model中，仅支持监听一个方法
function BaseModel:listenGlobalResponse(callback)
    self._hasGlobalListener = true
    ServerManager:listenGlobalResponse(self, callback)
end

function BaseModel:removeGlobalResponseListener()
    if self._hasGlobalListener then
        self._hasGlobalListener = false
        ServerManager:removeGlobalResponseListener(self)
    end
end

--全局监听，在分发事件之后处理，注意：在同一个model中，仅支持监听一个方法
function BaseModel:listenGlobalResponseAfter(callback)
    self._hasGlobalListenerAfter = true
    ServerManager:listenGlobalResponseAfter(self, callback)
end

function BaseModel:removeGlobalResponseListenerAfter()
    if self._hasGlobalListenerAfter then
        self._hasGlobalListenerAfter = false
        ServerManager:removeGlobalResponseListenerAfter(self)
    end
end

--[[
-- @function listenNotifyResponse
-- @desc 监听服务端推送
-- @param funName 监听的方法名称（跟msgId对应)
-- @param callback 回调函数
--]]
function BaseModel:listenNotifyResponse(funName, callback)
    self._hasNotifylListener = true
    ServerManager:listenNotifyResponse(self, funName, callback)
end

--[[
-- @function removeNotifyResponseListener
-- @desc 删除监听服务端推送
-- @param funName 监听的方法名称（跟msgId对应)
--]]
function BaseModel:removeNotifyResponseListener(funName)
    if self._hasNotifylListener then
        self._hasNotifylListener = false
        ServerManager:removeNotifyResponseListener(self, funName)
    end
end

function BaseModel:registerFullTimer(year, month, day, hour, min, sec,  callback)
    ModelManager:registerFullTimer(year, month, day, hour, min, sec, self, callback)
end

function BaseModel:registerTimer(hour, min, sec, callback)
    ModelManager:registerTimer(hour, min, sec, self, callback)
end


function BaseModel:clearTimer()
    ModelManager:clearSelfTimer(self)
end

function BaseModel:updateTableDataAuto(tableName,data)
    for k,v in pairs(data) do
        if type(v) == 'table' then
            if tableName[k] == nil then
                tableName[k] = {}
            end
            self:updateTableDataAuto(tableName[k],v)
        else
            tableName[k] = v;
        end
    end
end

return BaseModel