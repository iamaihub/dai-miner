using System;
using System.Threading.Tasks;
using GLTFast;
using MoonSharp.Interpreter;
using UnityEngine;
using UnityEngine.AddressableAssets;

// The first-person room the miner shows in #exp-space.
// Addressables loads the room, glTFast loads a shared model, MoonSharp runs Lua.
public class SpaceRoom : MonoBehaviour
{
    public string roomAddress = "space-room";

    async void Start()
    {
        Script.DefaultOptions.DebugPrint = message => Debug.Log(message);
        try
        {
            Script.RunString("print('dai space')");
        }
        catch (Exception err)
        {
            Debug.LogWarning("MoonSharp: " + err.Message);
        }
        await LoadRoom();
    }

    public async Task LoadRoom()
    {
        try
        {
            var handle = Addressables.LoadAssetAsync<GameObject>(roomAddress);
            var prefab = await handle.Task;
            if (prefab != null) Instantiate(prefab, transform);
        }
        catch (Exception err)
        {
            Debug.Log("Addressables room is not built yet: " + err.Message);
        }
    }

    public async Task<bool> LoadModel(string path)
    {
        var gltf = new GltfImport();
        var ok = await gltf.Load(path);
        if (!ok) return false;
        await gltf.InstantiateMainSceneAsync(transform);
        return true;
    }
}
