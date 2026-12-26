using System.IO;
using UnityEditor;
using UnityEditor.AddressableAssets;
using UnityEditor.AddressableAssets.Settings;
using UnityEditor.SceneManagement;
using UnityEngine;

// Android, iOS, and the WebGL player the miner embeds in #exp-space.
public static class BuildPlayers
{
    const string ScenePath = "Assets/Scenes/Space.unity";

    [MenuItem("DAI/Build Android Player")]
    public static void BuildAndroid()
    {
        Prepare();
        Build(BuildTarget.Android, "Builds/Android/DaiSpace.apk");
    }

    [MenuItem("DAI/Build iOS Player")]
    public static void BuildIos()
    {
        Prepare();
        Build(BuildTarget.iOS, "Builds/iOS");
    }

    [MenuItem("DAI/Build WebGL Player")]
    public static void BuildWeb()
    {
        Prepare();
        Build(BuildTarget.WebGL, "Builds/WebGL");
    }

    static void Prepare()
    {
        EnsureAddressables();
        EnsureScene();
        PlayerSettings.companyName = "iamai";
        PlayerSettings.productName = "DAI Space";
        PlayerSettings.SetApplicationIdentifier(BuildTargetGroup.Android, "com.dai.space");
        PlayerSettings.SetApplicationIdentifier(BuildTargetGroup.iOS, "com.dai.space");
        PlayerSettings.SetApplicationIdentifier(BuildTargetGroup.Standalone, "com.dai.space");
        PlayerSettings.SetScriptingBackend(BuildTargetGroup.Android, ScriptingImplementation.IL2CPP);
        PlayerSettings.SetScriptingBackend(BuildTargetGroup.iOS, ScriptingImplementation.IL2CPP);
        PlayerSettings.Android.minSdkVersion = AndroidSdkVersions.AndroidApiLevel24;
        PlayerSettings.Android.targetArchitectures = AndroidArchitecture.ARM64;
        PlayerSettings.iOS.targetOSVersionString = "15.0";
        PlayerSettings.defaultInterfaceOrientation = UIOrientation.LandscapeLeft;
    }

    static void EnsureAddressables()
    {
        if (AddressableAssetSettingsDefaultObject.Settings != null) return;
        Directory.CreateDirectory("Assets/AddressableAssetsData");
        AddressableAssetSettingsDefaultObject.Settings = AddressableAssetSettings.Create(
            "Assets/AddressableAssetsData",
            "AddressableAssetSettings",
            true,
            true);
    }

    static void EnsureScene()
    {
        if (File.Exists(ScenePath)) return;
        Directory.CreateDirectory("Assets/Scenes");
        var scene = EditorSceneManager.NewScene(NewSceneSetup.DefaultGameObjects, NewSceneMode.Single);
        var room = new GameObject("SpaceRoom");
        room.AddComponent<SpaceRoom>();
        EditorSceneManager.SaveScene(scene, ScenePath);
    }

    static void Build(BuildTarget target, string location)
    {
        var parent = Path.GetDirectoryName(location);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        var options = new BuildPlayerOptions
        {
            scenes = new[] { ScenePath },
            locationPathName = location,
            target = target,
            options = BuildOptions.None,
        };
        var report = BuildPipeline.BuildPlayer(options);
        if (report.summary.result != UnityEditor.Build.Reporting.BuildResult.Succeeded)
            throw new System.Exception("DAI space player build failed: " + report.summary.result);
    }
}
